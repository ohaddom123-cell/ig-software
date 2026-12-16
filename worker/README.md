# Reel processing worker

`run.ts` is the worker entry point. It runs inside a Vercel Sandbox
restored from a pre-built snapshot (whisper.cpp already compiled, the
Whisper model already downloaded) — never inside a normal Next.js
serverless function, which has no C compiler and can't run a real
headless-Chrome render.

It is triggered automatically (see `src/lib/reels/triggerWorker.ts`) when
a reel is submitted or reprocessed, and by a daily safety-net cron
(`/api/cron/process-reels`) that catches anything the on-submission
trigger missed.

## Rebuilding the snapshot

The snapshot (`REEL_WORKER_SNAPSHOT_ID` env var) **expires 7 days after
creation** (a Vercel Sandbox API default this session couldn't override —
see the handover report). Rebuild it before then, or the moment
`triggerReelWorker()` starts failing with a snapshot-not-found error.

This has to be run from somewhere with Vercel API access (the Vercel MCP
tools, or `vercel` CLI with equivalent Sandbox commands) — it is **not**
part of the Next.js app's own deploy.

1. Create a sandbox (`timeout` around 1,800,000ms — this account's actual
   ceiling turned out to be lower than the documented schema maximum;
   1,800,000 is confirmed to work):
   ```
   Sandbox.create({
     name: "reel-worker-snapshot-build",
     timeout: 1_800_000,
     persistent: false,
   })
   ```
2. Write this directory's contents into the sandbox, plus:
   `src/lib/reels/{segments,remapCaptions,silenceDetect,media,transcribe,render,jobQueue,processReel,validateFootageUrl}.ts`,
   `src/lib/storage/{types,supabaseStorage,index}.ts`,
   `src/db/{schema,client}.ts`, `remotion/*.tsx`, `remotion/index.ts`,
   and a `package.json` with this project's `@remotion/*`, `remotion`,
   `@supabase/supabase-js`, `drizzle-orm`, `postgres`, `ffmpeg-static`,
   `zod`, `tsx` dependencies (see `npm install` step below — no
   `@vercel/sandbox` or Next.js needed in the worker itself).
3. In the sandbox, run, in one command (the sandbox's `timeout` is an
   **absolute wall-clock cap from creation**, not an idle timer — do this
   in as few round-trips as possible):
   ```bash
   npm install \
     && sudo apt-get update -qq && sudo apt-get install -y -qq build-essential libnss3 libnspr4 fontconfig fonts-culmus fonts-dejavu-core \
     && npx tsx -e '
         import("@remotion/install-whisper-cpp").then(async (w) => {
           await w.installWhisperCpp({ to: "/vercel/.whisper-cpp", version: "1.5.5" });
           await w.downloadWhisperModel({ model: "small", folder: "/vercel/.whisper-cpp" });
         });
       '
   ```
   `build-essential` is **not** in Vercel's default "universal" sandbox
   image — installing it is a real, necessary step, confirmed by it
   failing with `spawn make ENOENT` without it. `libnss3`/`libnspr4`
   aren't in it either — without them, headless Chrome (which Remotion's
   render step needs) fails to even launch, with "error while loading
   shared libraries: libnspr4.so: cannot open shared object file" — found
   by running a real reel through a real Sandbox worker, not assumed.

   **The base image also has no fonts at all** — no `fontconfig`, no
   `/usr/share/fonts`, no `/etc/fonts` (confirmed directly: `fc-list`
   reports "command not found", and both font directories don't exist).
   Headless Chrome then renders literally zero visible pixels for ANY
   DOM text, regardless of how correct the surrounding CSS/React is —
   this is why captions appeared to render successfully (the job
   completed, the video played) but no caption text was ever visible, on
   every job processed from a snapshot missing these packages.
   `fonts-culmus` is Debian/Ubuntu's standard Hebrew font package; add
   `fonts-dejavu-core` too for Latin-text fallback. Verify after
   installing with `fc-cache -f && fc-list | wc -l` — it should report a
   non-zero number of fonts (56 with just these two packages).
4. Verify before snapshotting: `/vercel/.whisper-cpp/main` (the compiled
   binary) and `/vercel/.whisper-cpp/ggml-small.bin` (the model) both
   exist, that headless Chrome can actually launch:
   `ldd node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell | grep "not found"`
   should print nothing, and that `fc-list` (see above) lists fonts —
   checking that Chrome *launches* is not enough to catch the missing-fonts
   issue, since it launches fine either way and only silently renders no
   text.
5. Snapshot the session (`create_sandboxes_sessions_by_session_id_snapshot_v3`
   or the CLI equivalent) and set the resulting `snap_...` ID as
   `REEL_WORKER_SNAPSHOT_ID` on the Vercel project (all environments).
6. Sanity check: create a *new* sandbox with `source: {type: "snapshot",
   snapshotId: "snap_..."}` and confirm the same two files exist without
   re-running any install step — that's the whole point of the snapshot.

## ivrit.ai's Hebrew-trained model (what production uses)

Production sets `WHISPER_MODEL=ivrit-large-v3-turbo`:
[ivrit-ai/whisper-large-v3-turbo-ggml](https://huggingface.co/ivrit-ai/whisper-large-v3-turbo-ggml),
Whisper large-v3-turbo fine-tuned on Hebrew speech. Apache-2.0 licensed and
already in whisper.cpp's ggml format, so no conversion is needed; whisper.cpp
1.5.5 loads it as-is (`n_mels = 128`, `n_text_layer = 4`).
`src/lib/reels/transcribe.ts` (`IVRIT_MODEL_URLS`) knows where to download it
from, since `@remotion/install-whisper-cpp`'s `downloadWhisperModel` only
knows the official Whisper repo.

Measured in a 4 vCPU worker sandbox on the same 45s Hebrew clip
(December 2026):

| Model | File | Time |
| --- | --- | --- |
| `medium` (standard Whisper) | 1.5GB | 68s |
| `ivrit-large-v3-turbo` | 1.6GB | 69s |
| `ivrit-v2-d4` (older ivrit.ai, large-v2 based) | 3.1GB | 242s |

`ivrit-v2-d4` still works as a `WHISPER_MODEL` value, but at 3.5x the time it
would push longer reels back into the worker's time limit, so it isn't used.

The model must be baked into the snapshot (never downloaded inside a
production job). From a sandbox restored from the current snapshot:
```bash
cd /vercel/.whisper-cpp
curl -sSfL -o ggml-ivrit-large-v3-turbo.bin.partial \
  https://huggingface.co/ivrit-ai/whisper-large-v3-turbo-ggml/resolve/main/ggml-model.bin
mv ggml-ivrit-large-v3-turbo.bin.partial ggml-ivrit-large-v3-turbo.bin
sha256sum ggml-ivrit-large-v3-turbo.bin
# c8090411113357097bfafc2b8e228ec1639fa7f5fe4ecb5d054ac0ccef8641b1
```
The file name has to be `ggml-<WHISPER_MODEL>.bin`, because that is the path
`@remotion/install-whisper-cpp` looks for. Then snapshot the sandbox and
point `REEL_WORKER_SNAPSHOT_ID` at it, as in step 5 above.

## Word aligner (cutting single words) — not in the live snapshot yet

The review editor can cut single words, using word timings from
`worker/align.py` (called by `src/lib/reels/align.ts` right after
transcription). It needs Python packages and a model baked into the
snapshot under `/vercel/.aligner`; without that folder the worker logs
"Word aligner not installed" and reels stay line-level, so an older
snapshot keeps working unchanged.

Why a separate model: whisper.cpp's word timestamps were cut-tested on a
real 45s Hebrew clip (cut 6 words, re-transcribe the result). whisper.cpp
1.5.5 with `--max-len 1 --split-on-word` ran about a word early; 1.7.6 with
`--dtw large.v3.turbo` damaged neighbouring words in 4 of 6 cuts. CTC forced
alignment with a Hebrew wav2vec2 model removed all 6 words with the
neighbours intact (one word's first letter, a soft ה, was slightly clipped
at the old midpoint edges, which is why `EDGE_FRACTION` in align.py puts the
edge nearer the earlier word — that value still has to be confirmed by
re-running the cut test below).

Model: `imvladikon/wav2vec2-xls-r-300m-lm-hebrew`, Apache-2.0, revision
`a532e94f9747ade06ec9b3a45aee3d7965dd8f84`. Only these files are needed
(the 5-gram language model in the repo is not used): `config.json`,
`model.safetensors` (1,261,938,632 bytes), `preprocessor_config.json`,
`vocab.json` (30 tokens: `|`, 27 Hebrew letters with final forms, `[UNK]`,
`[PAD]` = blank), `tokenizer_config.json`, `special_tokens_map.json`,
`added_tokens.json`. Another Hebrew wav2vec2 model scored as well but has
no license on its model card, so it was not used.

Bake it in (in a sandbox from the current snapshot, 4 vCPU):

```bash
mkdir -p /vercel/.aligner/model /vercel/.aligner/site
pip3 install --target /vercel/.aligner/site \
  --index-url https://download.pytorch.org/whl/cpu torch
pip3 install --target /vercel/.aligner/site transformers numpy
REV=a532e94f9747ade06ec9b3a45aee3d7965dd8f84
for f in config.json model.safetensors preprocessor_config.json vocab.json \
         tokenizer_config.json special_tokens_map.json added_tokens.json; do
  curl -fL -o /vercel/.aligner/model/$f \
    https://huggingface.co/imvladikon/wav2vec2-xls-r-300m-lm-hebrew/resolve/$REV/$f
done
sha256sum /vercel/.aligner/model/*   # record the hashes here
```

Then copy in the changed worker files at the merged commit (as for any code
change), and before snapshotting:

1. Run `renderReel` on the 45s test clip and check the log line
   "Aligned N words" (about 25s on 4 vCPUs for that clip).
2. Cut test: rerender with the words ואף, יגאל, הוא, העיקריות, גם, בפעם cut
   (`clipRangesFromWordSelection`), re-transcribe the output, and check that
   each is gone and its neighbours are whole ("עיון, תרגום", "צדק אלון",
   "שבו חי", "מטרותיו של הפרויקט", "יש כמה", "לאור הראשונה").
3. Snapshot as usual. The snapshot grows by about 2.6GB.

Vercel Sandbox usage counts against the plan's monthly allowance (the Hobby
allowance ran out in December 2026 from build/test sessions alone), so keep
these sessions few and short.

## Model history

`"small"` was the first default (fast, but weak on Hebrew), then production
moved to `"medium"` for accuracy, then to `ivrit-large-v3-turbo` (above) at
the same speed as medium. `"small"` remains the code's fallback when
`WHISPER_MODEL` is unset, and the snapshot still contains `small` and
`medium` so switching back is only an env change plus a redeploy.
