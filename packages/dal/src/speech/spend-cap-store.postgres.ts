import type { Db } from "@rakazo/db";
import type { SpendCapStore } from "./spend-cap-store.js";
import { assertMicros, assertSpendKey } from "./spend-cap-store.js";

/**
 * One row per (organization, period) in `spend_cap_periods`. `charge` is one statement: the
 * first charge inserts the row (only when it fits the cap) and later ones update it with
 * `WHERE spent + cost <= cap`, so no row comes back when the charge would exceed the cap.
 * Callers run it in the context the table's row security needs (the system, as the worker does).
 */
export function createPostgresSpendCapStore(prisma: Db): SpendCapStore {
  return {
    async charge({ organizationId, period, costMicros, capMicros }) {
      assertSpendKey(organizationId, period);
      assertMicros(costMicros, "costMicros");
      assertMicros(capMicros, "capMicros");
      const rows = await prisma.$queryRaw<Array<{ spent: string }>>`
        INSERT INTO spend_cap_periods AS p ("organizationId", period, "spentMicros")
        SELECT ${organizationId}, ${period}, ${BigInt(costMicros)}::bigint
        WHERE ${BigInt(costMicros)}::bigint <= ${BigInt(capMicros)}::bigint
        ON CONFLICT ("organizationId", period) DO UPDATE
          SET "spentMicros" = p."spentMicros" + EXCLUDED."spentMicros", "updatedAt" = now()
          WHERE p."spentMicros" + EXCLUDED."spentMicros" <= ${BigInt(capMicros)}::bigint
        RETURNING "spentMicros"::text AS spent`;
      const row = rows[0];
      return row ? { allowed: true, spentMicros: Number(row.spent) } : { allowed: false };
    },
    async spent(organizationId, period) {
      assertSpendKey(organizationId, period);
      const rows = await prisma.$queryRaw<Array<{ spent: string }>>`
        SELECT "spentMicros"::text AS spent FROM spend_cap_periods
        WHERE "organizationId" = ${organizationId} AND period = ${period}`;
      return rows[0] ? Number(rows[0].spent) : 0;
    },
  };
}
