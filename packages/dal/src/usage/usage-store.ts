import { defineStore } from "../types.js";

/**
 * Model usage history and its totals (D7, epic #1). A usage record is spend that really
 * happened, so it is append-only and outlives the bot and run it names. Totals are per
 * (space, user, funding source); the store keeps them current as records arrive, which is what
 * lets a backend without SQL aggregates answer a summary with a couple of reads.
 */
type UsageFundingSource = "customer" | "operator";

export type UsageEntry = {
  /** Generated when omitted. */
  readonly id?: string;
  readonly fundingSource: UsageFundingSource;
  readonly spaceId: string;
  readonly userId: string;
  readonly botId?: string | null;
  readonly runId?: string | null;
  readonly parentRunId?: string | null;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly cacheWrite1hTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly costUsd?: number | null;
  readonly costSource?: string | null;
  readonly pricingVersion?: string | null;
  readonly usageSource?: string | null;
  readonly providerRequestId?: string | null;
  /** The provider call this record accounts for; a second record with the same call is ignored. */
  readonly callId?: string | null;
  readonly operationId?: string | null;
  readonly operationKind: string;
  readonly agentId?: string | null;
  readonly billing?: string | null;
  readonly createdAt?: Date;
};

export type UsageRow = Required<
  Pick<UsageEntry, "id" | "spaceId" | "userId" | "provider" | "model" | "operationKind">
> & {
  readonly botId: string | null;
  readonly runId: string | null;
  readonly parentRunId: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly cacheWrite1hTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: number | null;
  readonly costSource: string | null;
  readonly pricingVersion: string | null;
  readonly usageSource: string | null;
  readonly callId: string | null;
  readonly operationId: string | null;
  readonly agentId: string | null;
  readonly createdAt: Date;
};

export type UsageMeasure = "inputTokens" | "outputTokens" | "totalTokens" | "costUsd";

/** Sums and how many records carried each figure, so a caller can tell a total is incomplete. */
export type UsageAggregate = {
  readonly calls: number;
  readonly sums: Readonly<Record<UsageMeasure, number>>;
  readonly counts: Readonly<Record<UsageMeasure, number>>;
  /** Image, speech and other media calls: they count no tokens. */
  readonly mediaCalls: number;
  /** Media calls with no known cost. */
  readonly mediaUnpriced: number;
};

export type UsageSummary = {
  readonly total: UsageAggregate;
  readonly models: ReadonlyArray<UsageAggregate & { provider: string; model: string }>;
  /** Distinct runs, a run and its sub-runs counting once (by parent run). */
  readonly runs: number;
};

export type UsageScope = {
  readonly spaceId: string;
  readonly userId: string;
  readonly fundingSource: UsageFundingSource;
};

export interface UsageStore {
  /** Appends a record and updates the totals; false when its callId was already recorded. */
  append(entry: UsageEntry): Promise<boolean>;
  /** The newest records, newest first. */
  listRecent(scope: UsageScope, limit: number): Promise<UsageRow[]>;
  summarize(scope: UsageScope): Promise<UsageSummary>;
}

export const USAGE_STORE = defineStore<UsageStore>("UsageStore");
