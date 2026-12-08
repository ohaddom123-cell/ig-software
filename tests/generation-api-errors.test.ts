import { describe, expect, it } from "vitest";
import { APIConnectionError, APIError } from "@anthropic-ai/sdk";
import { describeApiFailure } from "@/lib/generation/generateWeeklyCalendar";

// The SDK builds these from the HTTP response; APIError.generate is the same
// factory it uses, so instanceof checks behave as they do in production.
function apiError(status: number, message: string) {
  return APIError.generate(
    status,
    { type: "error", error: { type: "invalid_request_error", message }, request_id: "req_test" },
    undefined,
    new Headers(),
  );
}

describe("describeApiFailure", () => {
  it("says the Anthropic account is out of credit, not just 'status 400'", () => {
    // Verbatim from the production failures of Dec 1–8.
    const err = apiError(
      400,
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    );
    const message = describeApiFailure(err);
    expect(message).toMatch(/out of credit/);
    expect(message).toMatch(/console\.anthropic\.com/);
    expect(message).toMatch(/brief has been saved/);
  });

  it("passes Anthropic's own reason through for any other rejected request", () => {
    const err = apiError(400, "tools.0.input_schema: unsupported keyword 'minLength'");
    expect(describeApiFailure(err)).toContain("status 400: tools.0.input_schema: unsupported keyword 'minLength'");
  });

  it("points at the API key on a 401", () => {
    expect(describeApiFailure(apiError(401, "invalid x-api-key"))).toMatch(/ANTHROPIC_API_KEY/);
  });

  it("asks to retry later on a 429", () => {
    expect(describeApiFailure(apiError(429, "Number of request tokens has exceeded your rate limit"))).toMatch(
      /busy right now/,
    );
  });

  it("explains a network failure", () => {
    const err = new APIConnectionError({ message: "Connection error." });
    expect(describeApiFailure(err)).toMatch(/Couldn't reach the AI service/);
  });
});
