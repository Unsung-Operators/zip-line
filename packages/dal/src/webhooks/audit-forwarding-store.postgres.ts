import type { Db } from "@rakazo/db";
import type { AuditForwardingStore } from "./audit-forwarding-store.js";

/** Today's behaviour behind the interface: the `audit_event_forwarding` row (id `default`). */
export function createPostgresAuditForwardingStore(
  prisma: Pick<Db, "auditEventForwarding">,
  id = "default",
): AuditForwardingStore {
  return {
    async load() {
      const row = await prisma.auditEventForwarding.upsert({
        where: { id },
        create: { id },
        update: {},
      });
      return {
        lastCreatedAt: row.lastCreatedAt,
        lastEventId: row.lastEventId,
        failures: row.failures,
        nextAttemptAt: row.nextAttemptAt,
      };
    },
    async recordFailure({ failures, nextAttemptAt }) {
      const data = { failures, nextAttemptAt };
      await prisma.auditEventForwarding.upsert({
        where: { id },
        create: { id, ...data },
        update: data,
      });
    },
    async recordDelivered(cursor) {
      const data = {
        lastCreatedAt: cursor.createdAt,
        lastEventId: cursor.id,
        failures: 0,
        nextAttemptAt: null,
      };
      await prisma.auditEventForwarding.upsert({
        where: { id },
        create: { id, ...data },
        update: data,
      });
    },
  };
}
