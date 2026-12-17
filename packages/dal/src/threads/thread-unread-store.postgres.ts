import type { Db } from "@rakazo/db";
import { markThreadUnreadFromFor, runAsSystem } from "@rakazo/db";
import type { ThreadUnreadStore } from "./thread-unread-store.js";

/** Today's behaviour behind the interface: `thread_reads` rows, written with the thread held. */
export function createPostgresThreadUnreadStore(prisma: Db): ThreadUnreadStore {
  return {
    markUnreadFrom: (reader, messageId) => markThreadUnreadFromFor(prisma, reader, messageId),
    async markUnreadForMembers(thread, { seq, recipients }) {
      if (recipients.length === 0) return;
      await runAsSystem(
        "mark a chat unread for the members of its Space",
        () =>
          prisma.$executeRaw`
          INSERT INTO thread_reads ("threadId", "userId", "spaceId", unread, "lastReadSeq")
          SELECT t.id, r.id, t."spaceId", true, ${seq - 1}::int
          FROM threads t, unnest(${[...recipients]}::text[]) AS r(id)
          WHERE t.id = ${thread.threadId} AND t."spaceId" = ${thread.spaceId}
          ON CONFLICT ("threadId", "userId") DO UPDATE SET unread = true`,
      );
    },
  };
}
