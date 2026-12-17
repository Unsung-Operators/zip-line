import type { Dal, UsageAggregate, UsageMeasure, UsageStore, UsageSummary } from "@rakazo/dal";
import { createPostgresUsageStore, USAGE_STORE } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/** The usage store for the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function usageStore(deps: { prisma: PrismaClient; dal?: Dal }): UsageStore {
  return deps.dal ? deps.dal.store(USAGE_STORE) : createPostgresUsageStore(deps.prisma);
}

// A total that skips records without the figure would understate spend, so it reads as unknown.
// Media counts no tokens, and one without a known cost leaves the cost total to the others.
function complete(group: UsageAggregate, field: UsageMeasure): number | null {
  const missing = field === "costUsd" ? group.mediaUnpriced : group.mediaCalls;
  if (group.counts[field] + missing !== group.calls) return null;
  // A group of media only has no such figure.
  return group.counts[field] === 0 && group.calls > 0 ? null : group.sums[field];
}

function totals(group: UsageAggregate) {
  return {
    inputTokens: complete(group, "inputTokens"),
    outputTokens: complete(group, "outputTokens"),
    totalTokens: complete(group, "totalTokens"),
    costUsd: complete(group, "costUsd"),
    modelCalls: group.calls,
  };
}

export function presentUsageSummary(summary: UsageSummary) {
  return {
    ...totals(summary.total),
    runs: summary.runs,
    models: summary.models
      .map((group) => ({ provider: group.provider, model: group.model, ...totals(group) }))
      .sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || b.modelCalls - a.modelCalls),
  };
}
