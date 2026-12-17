import type { Db } from "@rakazo/db";
import { MEDIA_OPERATION_KINDS } from "@rakazo/db";
import type {
  UsageAggregate,
  UsageEntry,
  UsageMeasure,
  UsageRow,
  UsageScope,
  UsageStore,
} from "./usage-store.js";

const MEASURES = ["inputTokens", "outputTokens", "totalTokens", "costUsd"] as const;
const SUMS = { inputTokens: true, outputTokens: true, totalTokens: true, costUsd: true } as const;

type Group = {
  _sum: Record<UsageMeasure, number | null>;
  _count: Record<UsageMeasure | "_all", number>;
};

function aggregate(group: Group, media: { all: number; unpriced: number }): UsageAggregate {
  const pick = <T>(f: (m: UsageMeasure) => T) =>
    Object.fromEntries(MEASURES.map((m) => [m, f(m)])) as Record<UsageMeasure, T>;
  return {
    calls: group._count._all,
    sums: pick((m) => group._sum[m] ?? 0),
    counts: pick((m) => group._count[m]),
    mediaCalls: media.all,
    mediaUnpriced: media.unpriced,
  };
}

/** Today's behaviour behind the interface: the `usage_records` table, aggregated by SQL. */
export function createPostgresUsageStore(prisma: Db): UsageStore {
  return {
    async append(entry: UsageEntry) {
      const { createdAt, id, ...rest } = entry;
      const result = await prisma.usageRecord.createMany({
        data: [{ ...rest, ...(id ? { id } : {}), ...(createdAt ? { createdAt } : {}) }],
        skipDuplicates: true,
      });
      return result.count > 0;
    },
    async listRecent(scope: UsageScope, limit: number) {
      return (await prisma.usageRecord.findMany({
        where: scope,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
      })) as UsageRow[];
    },
    async summarize(scope: UsageScope) {
      const counts = { _all: true, ...SUMS } as const;
      const [result, modelGroups, runGroups, mediaGroups] = await Promise.all([
        prisma.usageRecord.aggregate({ where: scope, _sum: SUMS, _count: counts }),
        prisma.usageRecord.groupBy({
          by: ["provider", "model"],
          where: scope,
          _sum: SUMS,
          _count: counts,
        }),
        prisma.usageRecord.groupBy({ by: ["runId", "parentRunId"], where: scope }),
        prisma.usageRecord.groupBy({
          by: ["provider", "model"],
          where: { ...scope, operationKind: { in: MEDIA_OPERATION_KINDS } },
          _count: { _all: true, costUsd: true },
        }),
      ]);
      const media = (group?: { provider: string; model: string }) =>
        mediaGroups
          .filter((r) => !group || (r.provider === group.provider && r.model === group.model))
          .reduce(
            (t, r) => ({
              all: t.all + r._count._all,
              unpriced: t.unpriced + r._count._all - r._count.costUsd,
            }),
            { all: 0, unpriced: 0 },
          );
      return {
        total: aggregate(result, media()),
        models: modelGroups.map((g) => ({
          provider: g.provider,
          model: g.model,
          ...aggregate(g, media(g)),
        })),
        runs: new Set(runGroups.map((r) => r.parentRunId ?? r.runId).filter(Boolean)).size,
      };
    },
  };
}
