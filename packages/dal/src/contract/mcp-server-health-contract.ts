import { describe, expect, it } from "vitest";
import type { McpServerHealthStore } from "../integrations/mcp-server-health-store.js";

type Fixture = {
  store: McpServerHealthStore;
  /** Creates an MCP server at revision 1 with no health recorded; returns its id. */
  newServer: () => Promise<string>;
  /** An id no server has. */
  missingId: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `McpServerHealthStore` backend must have. */
export function describeMcpServerHealthContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`McpServerHealthStore contract: ${name}`, () => {
    async function withServer(test: (f: Fixture, id: string) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture, await fixture.newServer());
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("starts unknown and unchecked", () =>
      withServer(async ({ store }, id) => {
        expect(await store.get(id)).toMatchObject({
          serverId: id,
          revision: 1,
          status: "unknown",
          message: null,
          toolCount: null,
          checkedAt: null,
        });
      }));

    it("records an error with its message and a later ok clears the message", () =>
      withServer(async ({ store }, id) => {
        expect(await store.record(id, { status: "error", message: "boom", toolCount: 2 })).toBe(
          true,
        );
        expect(await store.get(id)).toMatchObject({
          status: "error",
          message: "boom",
          toolCount: 2,
        });
        expect((await store.get(id))?.checkedAt).toBeInstanceOf(Date);
        expect(await store.record(id, { status: "ok", message: "ignored", toolCount: 5 })).toBe(
          true,
        );
        expect(await store.get(id)).toMatchObject({ status: "ok", message: null, toolCount: 5 });
        await store.record(id, { status: "installing" });
        expect(await store.get(id)).toMatchObject({ status: "installing", toolCount: null });
      }));

    it("keeps at most 2000 characters of the message and drops an empty one", () =>
      withServer(async ({ store }, id) => {
        await store.record(id, { status: "error", message: "x".repeat(5000) });
        expect((await store.get(id))?.message).toHaveLength(2000);
        await store.record(id, { status: "error", message: "" });
        expect((await store.get(id))?.message).toBeNull();
      }));

    it("leaves the revision alone and only records for the named revision", () =>
      withServer(async ({ store }, id) => {
        expect(await store.record(id, { status: "error", message: "old" }, { revision: 2 })).toBe(
          false,
        );
        expect(await store.get(id)).toMatchObject({ status: "unknown", revision: 1 });
        expect(await store.record(id, { status: "ok" }, { revision: 1 })).toBe(true);
        expect(await store.get(id)).toMatchObject({ status: "ok", revision: 1 });
      }));

    it("never lets an older observation replace a newer one", () =>
      withServer(async ({ store }, id) => {
        const newer = new Date("2026-01-02T00:00:00.000Z");
        const older = new Date("2026-01-01T00:00:00.000Z");
        expect(await store.record(id, { status: "ok" }, { observedAt: newer })).toBe(true);
        expect(
          await store.record(id, { status: "error", message: "stale" }, { observedAt: older }),
        ).toBe(false);
        expect(await store.get(id)).toMatchObject({ status: "ok", checkedAt: newer });
        expect(
          await store.record(id, { status: "error", message: "same" }, { observedAt: newer }),
        ).toBe(true);
      }));

    it("treats a missing server as a no-op", () =>
      withServer(async ({ store, missingId }) => {
        expect(await store.record(missingId, { status: "ok" })).toBe(false);
        expect(await store.get(missingId)).toBeUndefined();
      }));
  });
}
