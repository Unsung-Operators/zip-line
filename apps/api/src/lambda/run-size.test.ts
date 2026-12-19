import { describe, expect, it } from "vitest";
import { requestedRunSize } from "./run-size.js";

const req = (url: string, header?: string) => ({
  url,
  header: (name: string) => (name === "x-run-size" ? header : undefined),
});

describe("requestedRunSize", () => {
  it("ignores the size when no allow list is set", () => {
    expect(requestedRunSize(req("http://x/a?size=bogus"), undefined)).toEqual({
      ok: true,
      size: undefined,
    });
  });
  it("accepts an allowed size from the query or header", () => {
    expect(requestedRunSize(req("http://x/a?size=Large"), "small,large")).toEqual({
      ok: true,
      size: "large",
    });
    expect(requestedRunSize(req("http://x/a", "small"), "small")).toEqual({
      ok: true,
      size: "small",
    });
  });
  it("rejects sizes outside the allow list or unknown", () => {
    expect(requestedRunSize(req("http://x/a?size=large"), "small").ok).toBe(false);
    expect(requestedRunSize(req("http://x/a?size=huge"), "huge,small").ok).toBe(false);
  });
});
