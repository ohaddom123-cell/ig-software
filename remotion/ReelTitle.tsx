import React from "react";
import { AbsoluteFill } from "remotion";

/**
 * The reel's title, shown at the top for its whole length — the CapCut
 * style the reviewer asked for. It sits between Instagram's own top bar
 * (about the first 220px) and the middle of the frame: on a horizontal
 * video, which is centred with black bars (see CaptionedReel.tsx), that's
 * inside the top bar; on a vertical one the dark backing keeps it readable
 * over the picture.
 */
export const ReelTitle: React.FC<{ title: string }> = ({ title }) => {
  const fontSize = title.length > 45 ? 62 : 80;
  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          top: 250,
          height: 400,
          left: 0,
          right: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            fontFamily: "Heebo, Arial, sans-serif",
            fontWeight: 900,
            fontSize,
            lineHeight: 1.15,
            color: "#ffffff",
            textAlign: "center",
            textWrap: "balance",
            direction: "rtl",
            maxWidth: "88%",
            padding: "18px 32px",
            borderRadius: 24,
            backgroundColor: "rgba(0, 0, 0, 0.55)",
          }}
        >
          {title}
        </div>
      </div>
    </AbsoluteFill>
  );
};
