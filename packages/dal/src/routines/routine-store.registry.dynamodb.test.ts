import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDalFromParts } from "../registry.js";
import { SPACE_STATE_STORE } from "../spaces/index.js";
import type { Locks } from "../types.js";
import { ROUTINE_STORE } from "./index.js";

const locks = {} as Locks;
const id = () => randomUUID().replaceAll("-", "");

describe.skipIf(!dynamoTestEndpoint)(
  "routine scan on the DynamoDB backend, through the registry",
  () => {
    it("leaves paused Spaces out without a hand-wired loader", async () => {
      const handle = await createTestHandle();
      const dal = createDalFromParts("dynamodb", locks, { dynamodb: handle });
      const routines = dal.store(ROUTINE_STORE);
      const spaces = dal.store(SPACE_STATE_STORE);
      const live = `space${id()}`;
      const paused = `space${id()}`;
      const make = (spaceId: string, name: string, at: string) =>
        routines.create({
          spaceId,
          botId: `bot${id()}`,
          userId: `user${id()}`,
          name,
          prompt: "p",
          active: true,
          nextRunAt: new Date(at),
        });
      const kept = await make(live, "kept", "2006-03-01T00:00:00.000Z");
      const hidden = await make(paused, "hidden", "2006-03-01T00:00:01.000Z");
      const later = await make(live, "later", "2006-03-01T00:00:02.000Z");
      await spaces.setPaused(paused, true);

      const now = new Date("2006-04-01T00:00:00.000Z");
      const scan = await routines.listDue({ now, limit: 1000, excludePausedSpaces: true });
      const ids = scan.items.map((r) => r.id);
      expect(ids).toContain(kept.id);
      expect(ids).toContain(later.id);
      expect(ids).not.toContain(hidden.id);

      // Without the flag the paused Space's routine is still there, and a full page is filled past it.
      const all = await routines.listDue({ now, limit: 1000 });
      expect(all.items.map((r) => r.id)).toContain(hidden.id);
      const first = await routines.listDue({ now, limit: 1, excludePausedSpaces: true });
      expect(first.items).toHaveLength(1);
      expect(first.items[0]?.spaceId).toBe(live);

      await spaces.setPaused(paused, false);
      const resumed = await routines.listDue({ now, limit: 1000, excludePausedSpaces: true });
      expect(resumed.items.map((r) => r.id)).toContain(hidden.id);
    });
  },
);
