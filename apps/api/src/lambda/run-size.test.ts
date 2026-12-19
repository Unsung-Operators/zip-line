import { describe, expect, it } from "vitest";
import { requestedRunSize } from "./run-size.js";

const req = (url: string, header?: string) => ({
  url,
  header: (name: string) => (name === "x-run-size" ? header : undefined),
});

describe("requestedRunSize", () => {
  it("reads nothing unless the Lambda executor or a size list is configured", () => {
    expect(requestedRunSize(req("http://x/a?size=bogus"), {})).toEqual({
      ok: true,
      size: undefined,
    });
  });

  it("accepts an offered size from the query or header", () => {
    const env = { RUN_EXECUTOR: "lambda" };
    expect(requestedRunSize(req("http://x/a?size=2GB"), env)).toEqual({ ok: true, size: "2gb" });
    expect(requestedRunSize(req("http://x/a", "512mb"), env)).toEqual({
      ok: true,
      size: "512mb",
    });
    expect(requestedRunSize(req("http://x/a"), env)).toEqual({ ok: true, size: undefined });
  });

  it("rejects sizes that are unknown or outside the list", () => {
    expect(requestedRunSize(req("http://x/a?size=huge"), { RUN_EXECUTOR: "lambda" }).ok).toBe(
      false,
    );
    expect(requestedRunSize(req("http://x/a?size=4gb"), { LAMBDA_RUN_SIZES: "1gb,2gb" }).ok).toBe(
      false,
    );
  });
});
