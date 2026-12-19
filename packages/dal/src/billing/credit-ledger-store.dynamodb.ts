import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DynamoHandle } from "../dynamodb/client.js";
import { DYNAMO_TRANSACTION_ITEM_LIMIT, systemKey } from "../dynamodb/keys.js";
import { DynamoWriteSet } from "../dynamodb/unit-of-work.js";
import type {
  CreditEntry,
  CreditEntryAttribution,
  CreditLedgerStore,
  CreditLot,
} from "./credit-ledger-store.js";
import { CreditLedgerFragmentedError, CreditsExhaustedError } from "./credit-ledger-store.js";

/**
 * Key design: see `docs/dal-credit-ledger.md`. Everything of one organization shares the
 * partition `SYS#CreditLedger#<org>`: entries `E#<createdMs>#<local id>` (read backwards for
 * newest first) and lots `L#<expiryRank>#<createdMs>#<lot id>` (a forward read is the allocation
 * order). The wallet balance is the item of the wallet store, and a global pointer
 * `SYS#CreditSource#<source>` keeps `source` (so `call:<callId>`) unique across organizations,
 * as the Postgres unique index does. Every mutation is one TransactWriteItems whose conditions
 * are the versions (`v`) of the lots and entry it read, so a lost race re-reads and recomputes.
 */
const LEDGER = "CreditLedger";
const WALLET = "CreditWallet";
const SOURCE = "CreditSource";
const ATTEMPTS = 12;
const PAD = 15;
const NEVER = "9".repeat(PAD);
/** A reserve writes the wallet, the source pointer and the entry besides its lots. */
export const DYNAMO_CREDIT_RESERVE_LOT_LIMIT = DYNAMO_TRANSACTION_ITEM_LIMIT - 10;
/** Expiry writes a lot and an expiry entry per lot, plus the wallet. */
const EXPIRE_BATCH = 45;

type Item = Record<string, unknown>;
type Allocation = { lotSk: string; lotId: string; amountMicros: number };
type Lot = {
  sk: string;
  id: string;
  organizationId: string;
  amountMicros: number;
  availableMicros: number;
  usedMicros: number;
  expiredMicros: number;
  expiresAt: number | null;
  createdAt: number;
  expirySk?: string;
  v: number;
};

const pad = (ms: number) => String(Math.max(0, Math.floor(ms))).padStart(PAD, "0");
const ledgerPk = (org: string) => systemKey(LEDGER, org);
const walletKey = (org: string) => ({ pk: systemKey(WALLET, org), sk: "#" });
const pointerKey = (source: string) => ({ pk: systemKey(SOURCE, source), sk: "#" });
/** The sort-key rank of an expiry: its epoch milliseconds, zero padded; the maximum for never. */
export const creditLotRank = (expiresAt: Date | null) =>
  expiresAt ? pad(expiresAt.getTime()) : NEVER;
const lotSortKey = (expiresAt: number | null, createdAt: number, id: string) =>
  `L#${expiresAt === null ? NEVER : pad(expiresAt)}#${pad(createdAt)}#${id}`;

/** `<org>|<createdMs>|<local>`: the organization and the sort key come out of the id itself. */
const entryId = (org: string, createdAt: number, local: string) =>
  `${org}|${pad(createdAt)}|${local}`;
function parseEntryId(id: string): { org: string; sk: string } | null {
  const first = id.indexOf("|");
  const second = first < 0 ? -1 : id.indexOf("|", first + 1);
  if (first <= 0 || second < 0) return null;
  return {
    org: id.slice(0, first),
    sk: `E#${id.slice(first + 1, second)}#${id.slice(second + 1)}`,
  };
}

const named = (error: unknown, name: string) => (error as { name?: string }).name === name;
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;
const num = (value: unknown) => (typeof value === "number" ? value : 0);

function checkMicros(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${label}`);
}

function toLot(item: Item): Lot {
  return {
    sk: item.sk as string,
    id: item.id as string,
    organizationId: item.organizationId as string,
    amountMicros: num(item.amountMicros),
    availableMicros: num(item.availableMicros),
    usedMicros: num(item.usedMicros),
    expiredMicros: num(item.expiredMicros),
    expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : null,
    createdAt: num(item.createdAt),
    expirySk: typeof item.expirySk === "string" ? item.expirySk : undefined,
    v: num(item.v),
  };
}

function toEntry(item: Item): CreditEntry {
  return {
    id: item.id as string,
    organizationId: item.organizationId as string,
    source: item.source as string,
    amountMicros: num(item.amountMicros),
    pending: item.pending === true,
    callId: typeof item.callId === "string" ? item.callId : null,
    attribution: {
      ...((item.attribution ?? {}) as CreditEntryAttribution),
      // A receipt replaces the funding snapshot the reservation held, as the Postgres column does.
      ...(item.usage === undefined ? {} : { usage: item.usage }),
    },
    providerRequestId: typeof item.providerRequestId === "string" ? item.providerRequestId : null,
    reconciliationState:
      typeof item.reconciliationState === "string" ? item.reconciliationState : null,
    createdAt: new Date(num(item.createdAt)),
  };
}

export function createDynamoCreditLedgerStore(handle: DynamoHandle): CreditLedgerStore {
  async function get(key: Record<string, unknown>): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: key, ConsistentRead: true }),
    );
    return result.Item;
  }

  async function query(
    org: string,
    condition: string,
    values: Item,
    options: { forward?: boolean; limit?: number; filter?: string } = {},
  ): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const items: Item[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: `pk = :pk AND ${condition}`,
          FilterExpression: options.filter,
          ExpressionAttributeValues: { ":pk": ledgerPk(org), ...values },
          ScanIndexForward: options.forward ?? true,
          Limit: options.filter ? undefined : options.limit,
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((page.Items ?? []) as Item[]));
      startKey = page.LastEvaluatedKey;
    } while (startKey && (options.limit === undefined || items.length < options.limit));
    return options.limit === undefined ? items : items.slice(0, options.limit);
  }

  /** The open lots that are not expired at `now`, in allocation order, until they cover `amount`. */
  async function openLots(org: string, now: number, amount: number): Promise<Lot[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const lots: Lot[] = [];
    let covered = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
          FilterExpression: "availableMicros > :zero",
          ExpressionAttributeValues: {
            ":pk": ledgerPk(org),
            ":from": `L#${pad(now + 1)}`,
            ":to": "L#~",
            ":zero": 0,
          },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of (page.Items ?? []) as Item[]) {
        const lot = toLot(item);
        lots.push(lot);
        covered += lot.availableMicros;
        if (covered >= amount) return lots;
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return lots;
  }

  /** Takes up to `amount` from the lots in order; returns what was allocated. */
  function allocate(lots: Lot[], amount: number): Allocation[] {
    const allocations: Allocation[] = [];
    let left = amount;
    for (const lot of lots) {
      if (left === 0) break;
      const used = Math.min(left, lot.availableMicros);
      if (used === 0) continue;
      lot.availableMicros -= used;
      lot.usedMicros += used;
      allocations.push({ lotSk: lot.sk, lotId: lot.id, amountMicros: used });
      left -= used;
    }
    return allocations;
  }

  async function send(writes: DynamoWriteSet, organizationId: string): Promise<void> {
    if (writes.items.length > DYNAMO_TRANSACTION_ITEM_LIMIT)
      throw new CreditLedgerFragmentedError(organizationId);
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    await handle.doc.send(new TransactWriteCommand({ TransactItems: writes.items }));
  }

  /** True when the transaction lost a race (a condition or a concurrent transaction): re-read. */
  function lostRace(error: unknown): boolean {
    if (!named(error, "TransactionCanceledException")) return false;
    const reasons =
      (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [];
    return reasons.some((reason) =>
      ["ConditionalCheckFailed", "TransactionConflict", "ThrottlingError"].includes(
        reason.Code ?? "",
      ),
    );
  }

  const backoff = (attempt: number) =>
    new Promise((resolve) => setTimeout(resolve, Math.random() * 15 * (attempt + 1)));

  /**
   * Bookkeeping fields of an entry. Bumps `v`, so a settlement that read the entry earlier
   * re-reads instead of writing over it. A condition that does not hold changes nothing.
   */
  async function annotate(
    entryId: string,
    change: { set: Item; remove?: string[]; when?: "pending" | "no-request-id" },
  ): Promise<void> {
    const parsed = parseEntryId(entryId);
    if (!parsed) return;
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const fields = Object.keys(change.set);
    const names: Record<string, string> = { "#v": "v" };
    const values: Item = { ":one": 1 };
    const assignments = fields.map((field, index) => {
      names[`#f${index}`] = field;
      values[`:f${index}`] = change.set[field];
      return `#f${index} = :f${index}`;
    });
    const removals = (change.remove ?? []).map((field, index) => {
      names[`#r${index}`] = field;
      return `#r${index}`;
    });
    let condition = "attribute_exists(pk)";
    if (change.when === "pending") {
      condition += " AND pending = :yes";
      values[":yes"] = true;
    } else if (change.when === "no-request-id") {
      condition += " AND attribute_not_exists(providerRequestId)";
    }
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: { pk: ledgerPk(parsed.org), sk: parsed.sk },
          UpdateExpression: `SET ${assignments.join(", ")}${assignments.length ? ", " : ""}#v = #v + :one${removals.length ? ` REMOVE ${removals.join(", ")}` : ""}`,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
    } catch (error) {
      if (!named(error, "ConditionalCheckFailedException")) throw error;
    }
  }

  function walletAdd(writes: DynamoWriteSet, org: string, delta: number, minimum?: number) {
    writes.update(walletKey(org), {
      expression: "SET #entity = :entity ADD balanceMicros :delta, #v :one",
      condition: minimum === undefined ? undefined : "balanceMicros >= :minimum",
      names: { "#entity": "entity", "#v": "v" },
      values: {
        ":entity": WALLET,
        ":delta": delta,
        ":one": 1,
        ...(minimum === undefined ? {} : { ":minimum": minimum }),
      },
    });
  }

  function lotUpdate(writes: DynamoWriteSet, org: string, before: Lot, after: Lot) {
    writes.update(
      { pk: ledgerPk(org), sk: before.sk },
      {
        expression:
          "SET availableMicros = :a, usedMicros = :u, expiredMicros = :x, expirySk = :es ADD #v :one",
        condition: "#v = :v",
        names: { "#v": "v" },
        values: {
          ":a": after.availableMicros,
          ":u": after.usedMicros,
          ":x": after.expiredMicros,
          ":es": after.expirySk ?? null,
          ":one": 1,
          ":v": before.v,
        },
      },
    );
  }

  /** The `expiry:<lot>` entry carries the lot's expired total, as in Postgres. */
  function expiryEntry(writes: DynamoWriteSet, org: string, lot: Lot, expired: number, at: number) {
    if (lot.expirySk) {
      writes.update(
        { pk: ledgerPk(org), sk: lot.expirySk },
        {
          expression: "SET amountMicros = :amount ADD #v :one",
          names: { "#v": "v" },
          values: { ":amount": -expired, ":one": 1 },
        },
      );
      return;
    }
    lot.expirySk = `E#${pad(at)}#expiry:${lot.id}`;
    writes.put(
      {
        pk: ledgerPk(org),
        sk: lot.expirySk,
        entity: "CreditEntry",
        id: entryId(org, at, `expiry:${lot.id}`),
        organizationId: org,
        source: `expiry:${lot.id}`,
        amountMicros: -expired,
        pending: false,
        attribution: {},
        createdAt: at,
        v: 1,
      },
      { expression: "attribute_not_exists(pk)" },
    );
  }

  async function lotsOf(org: string, sks: string[]): Promise<Map<string, Lot>> {
    const lots = new Map<string, Lot>();
    await Promise.all(
      [...new Set(sks)].map(async (sk) => {
        const item = await get({ pk: ledgerPk(org), sk });
        if (item) lots.set(sk, toLot(item));
      }),
    );
    return lots;
  }

  async function pointer(org: string, source: string, message: string) {
    const found = await get(pointerKey(source));
    if (found && found.organizationId !== org) throw new Error(message);
    return found;
  }

  return {
    async reserve({ organizationId, amountMicros, callId, attribution, now = new Date() }) {
      checkMicros(amountMicros, "reservation amount");
      if (organizationId.includes("|")) throw new Error("Invalid organization id");
      const source = `call:${callId}`;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const existing = await pointer(
          organizationId,
          source,
          "Model call belongs to another account",
        );
        if (existing) {
          const id = existing.entryId as string;
          const entry = await get({ pk: ledgerPk(organizationId), sk: parseEntryId(id)!.sk });
          const stored = (entry?.attribution ?? {}) as Record<string, unknown>;
          const given = (attribution ?? {}) as Record<string, unknown>;
          if (
            ["userId", "spaceId", "provider", "model"].some(
              (field) => given[field] !== undefined && stored[field] !== given[field],
            )
          )
            throw new Error("Model call attribution changed");
          if (given.usage !== undefined && !isDeepStrictEqual(stored.usage, clean(given.usage)))
            throw new Error("Model call funding snapshot changed");
          return { reservationId: id };
        }
        const wallet = await get(walletKey(organizationId));
        if (num(wallet?.balanceMicros) < amountMicros) throw new CreditsExhaustedError();
        const lots = await openLots(organizationId, now.getTime(), amountMicros);
        const before = new Map(lots.map((lot) => [lot.sk, { ...lot }]));
        const allocations = allocate(lots, amountMicros);
        // The wallet can hold value no open lot does (a lapsed lot not yet expired).
        if (allocations.reduce((sum, a) => sum + a.amountMicros, 0) < amountMicros)
          throw new CreditsExhaustedError();
        if (allocations.length > DYNAMO_CREDIT_RESERVE_LOT_LIMIT)
          throw new CreditLedgerFragmentedError(organizationId);

        const createdAt = Date.now();
        const id = entryId(organizationId, createdAt, callId);
        const writes = new DynamoWriteSet(handle.table);
        walletAdd(writes, organizationId, -amountMicros, amountMicros);
        writes.put(
          { ...pointerKey(source), entity: "CreditSource", organizationId, entryId: id },
          { expression: "attribute_not_exists(pk)" },
        );
        writes.put(
          {
            pk: ledgerPk(organizationId),
            sk: `E#${pad(createdAt)}#${callId}`,
            entity: "CreditEntry",
            id,
            organizationId,
            source,
            callId,
            amountMicros: -amountMicros,
            pending: true,
            attribution: clean(attribution ?? {}),
            allocations,
            reconciliationState: "pending",
            nextReconcileAt: createdAt + 5 * 60_000,
            createdAt,
            v: 1,
          },
          { expression: "attribute_not_exists(pk)" },
        );
        for (const allocation of allocations) {
          const after = lots.find((lot) => lot.sk === allocation.lotSk)!;
          lotUpdate(writes, organizationId, before.get(allocation.lotSk)!, after);
        }
        try {
          await send(writes, organizationId);
          return { reservationId: id };
        } catch (error) {
          if (!lostRace(error)) throw error;
          await backoff(attempt);
        }
      }
      throw new Error("Credit reservation lost too many races; try again.");
    },

    async settle(reservationId, costMicros, options = {}) {
      if (costMicros === null) return;
      if (!Number.isSafeInteger(costMicros) || costMicros < 0)
        throw new Error("Invalid model cost");
      const parsed = parseEntryId(reservationId);
      if (!parsed) return;
      const { org } = parsed;
      const now = (options.now ?? new Date()).getTime();
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const item = await get({ pk: ledgerPk(org), sk: parsed.sk });
        if (!item) return;
        const pending = item.pending === true;
        if (!pending && !options.reconcile) return;
        const amountMicros = -costMicros;
        const current = num(item.amountMicros);
        if (!pending && amountMicros === current) return;
        const allocations = ((item.allocations ?? []) as Allocation[]).map((a) => ({ ...a }));
        const difference = amountMicros - current;
        const writes = new DynamoWriteSet(handle.table);
        let walletDelta = 0;
        const changed = new Map<string, { before: Lot; after: Lot }>();

        if (difference > 0) {
          // A lower cost: the lots that funded the call get it back, newest allocation first.
          const funded = allocations.reduce((sum, a) => sum + a.amountMicros, 0);
          const unfunded = Math.max(-current - funded, 0);
          let refund = difference - unfunded;
          const lots = await lotsOf(
            org,
            allocations.map((a) => a.lotSk),
          );
          for (let i = allocations.length - 1; i >= 0 && refund > 0; i--) {
            const allocation = allocations[i]!;
            const original = lots.get(allocation.lotSk);
            if (!original) continue;
            const lot = changed.get(allocation.lotSk)?.after ?? { ...original };
            const returned = Math.min(refund, allocation.amountMicros);
            const availableBefore = lot.availableMicros;
            lot.usedMicros -= returned;
            let available = Math.max(lot.amountMicros - lot.usedMicros - lot.expiredMicros, 0);
            // Value returned to a lapsed lot is expired at once, never spendable again.
            if (lot.expiresAt !== null && lot.expiresAt <= now) {
              lot.expiredMicros += available;
              available = 0;
            }
            lot.availableMicros = available;
            walletDelta += available - availableBefore;
            allocation.amountMicros -= returned;
            refund -= returned;
            changed.set(allocation.lotSk, {
              before: changed.get(allocation.lotSk)?.before ?? original,
              after: lot,
            });
          }
        } else if (difference < 0) {
          // A higher cost takes more, expiring lots first; what no lot holds stays unfunded.
          const lots = await openLots(org, now, -difference);
          const before = new Map(lots.map((lot) => [lot.sk, { ...lot }]));
          allocations.push(...allocate(lots, -difference));
          for (const lot of lots) {
            const original = before.get(lot.sk)!;
            if (original.usedMicros === lot.usedMicros) continue;
            walletDelta += lot.availableMicros - original.availableMicros;
            changed.set(lot.sk, { before: original, after: lot });
          }
        }

        for (const { before, after } of changed.values()) {
          if (after.expiredMicros !== before.expiredMicros)
            expiryEntry(writes, org, after, after.expiredMicros, Date.now());
          lotUpdate(writes, org, before, after);
        }
        writes.update(
          { pk: ledgerPk(org), sk: parsed.sk },
          {
            expression:
              "SET pending = :no, amountMicros = :amount, allocations = :allocations ADD #v :one",
            condition: "#v = :v",
            names: { "#v": "v" },
            values: {
              ":no": false,
              ":amount": amountMicros,
              ":allocations": allocations.filter((a) => a.amountMicros > 0),
              ":one": 1,
              ":v": num(item.v),
            },
          },
        );
        if (walletDelta !== 0) walletAdd(writes, org, walletDelta);
        try {
          await send(writes, org);
          return;
        } catch (error) {
          if (!lostRace(error)) throw error;
          await backoff(attempt);
        }
      }
      throw new Error("Credit settlement lost too many races; try again.");
    },

    async addLot({ organizationId, source, amountMicros, expiresAt }) {
      checkMicros(amountMicros, "credit amount");
      if (organizationId.includes("|")) throw new Error("Invalid organization id");
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const existing = await pointer(
          organizationId,
          source,
          "Credit source belongs to another account",
        );
        if (existing) return { lotId: existing.entryId as string };
        const createdAt = Date.now();
        const local = randomUUID();
        const id = entryId(organizationId, createdAt, local);
        const expires = expiresAt ? expiresAt.getTime() : null;
        const lotSk = lotSortKey(expires, createdAt, id);
        const writes = new DynamoWriteSet(handle.table);
        walletAdd(writes, organizationId, amountMicros);
        writes.put(
          { ...pointerKey(source), entity: "CreditSource", organizationId, entryId: id },
          { expression: "attribute_not_exists(pk)" },
        );
        writes.put(
          {
            pk: ledgerPk(organizationId),
            sk: `E#${pad(createdAt)}#${local}`,
            entity: "CreditEntry",
            id,
            organizationId,
            source,
            amountMicros,
            pending: false,
            attribution: {},
            createdAt,
            v: 1,
          },
          { expression: "attribute_not_exists(pk)" },
        );
        writes.put(
          {
            pk: ledgerPk(organizationId),
            sk: lotSk,
            entity: "CreditLot",
            id,
            organizationId,
            amountMicros,
            availableMicros: amountMicros,
            usedMicros: 0,
            expiredMicros: 0,
            expiresAt: expires ?? undefined,
            createdAt,
            v: 1,
          },
          { expression: "attribute_not_exists(pk)" },
        );
        try {
          await send(writes, organizationId);
          return { lotId: id };
        } catch (error) {
          if (!lostRace(error)) throw error;
          await backoff(attempt);
        }
      }
      throw new Error("Credit grant lost too many races; try again.");
    },

    async expire(organizationId, now = new Date()) {
      let total = 0;
      let failures = 0;
      while (failures < ATTEMPTS) {
        // The due lots are one contiguous key range: expiry rank at or below `now`.
        const due = (
          await query(
            organizationId,
            "sk BETWEEN :from AND :to",
            { ":from": "L#", ":to": `L#${pad(now.getTime())}$`, ":zero": 0 },
            { filter: "availableMicros > :zero", limit: EXPIRE_BATCH },
          )
        ).map(toLot);
        if (due.length === 0) return { expiredMicros: total };
        const writes = new DynamoWriteSet(handle.table);
        let batch = 0;
        for (const original of due) {
          const lot = { ...original };
          lot.expiredMicros += lot.availableMicros;
          batch += lot.availableMicros;
          lot.availableMicros = 0;
          expiryEntry(writes, organizationId, lot, lot.expiredMicros, Date.now());
          lotUpdate(writes, organizationId, original, lot);
        }
        walletAdd(writes, organizationId, -batch);
        try {
          await send(writes, organizationId);
          total += batch;
          failures = 0;
        } catch (error) {
          if (!lostRace(error)) throw error;
          await backoff(failures++);
        }
      }
      throw new Error("Credit expiry lost too many races; try again.");
    },

    async getEntry(id) {
      const parsed = parseEntryId(id);
      if (!parsed) return null;
      const item = await get({ pk: ledgerPk(parsed.org), sk: parsed.sk });
      return item ? toEntry(item) : null;
    },

    async getEntryByCall(callId) {
      const found = await get(pointerKey(`call:${callId}`));
      if (!found || typeof found.entryId !== "string") return null;
      return this.getEntry(found.entryId);
    },

    async lotOfSource(organizationId, source) {
      const found = await get(pointerKey(source));
      if (!found || found.organizationId !== organizationId) return null;
      const lots = await this.listLots(organizationId);
      return lots.find((lot) => lot.id === found.entryId) ?? null;
    },

    async recordReceipt(id, usage, providerRequestId) {
      await annotate(id, {
        set: {
          usage: clean(usage),
          ...(providerRequestId ? { providerRequestId } : {}),
        },
        when: "pending",
      });
    },

    async setProviderRequestId(id, providerRequestId) {
      await annotate(id, {
        set: { providerRequestId },
        when: "no-request-id",
      });
    },

    async setReconciliation(id, update) {
      await annotate(id, {
        set: {
          reconciliationState: update.state,
          ...(update.providerRequestId ? { providerRequestId: update.providerRequestId } : {}),
          ...(update.nextReconcileAt instanceof Date
            ? { nextReconcileAt: update.nextReconcileAt.getTime() }
            : {}),
        },
        remove: update.nextReconcileAt === null ? ["nextReconcileAt"] : [],
      });
    },

    async listEntries(organizationId, options = {}) {
      const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
      const upper = options.before ? `E#${pad(options.before.getTime() - 1)}$` : "E#~";
      const items = await query(
        organizationId,
        "sk BETWEEN :from AND :to",
        { ":from": "E#", ":to": upper },
        { forward: false, limit },
      );
      return items.map(toEntry);
    },

    async listLots(organizationId) {
      const items = await query(organizationId, "begins_with(sk, :prefix)", { ":prefix": "L#" });
      return items.map((item) => {
        const lot = toLot(item);
        return {
          id: lot.id,
          organizationId: lot.organizationId,
          amountMicros: lot.amountMicros,
          availableMicros: lot.availableMicros,
          usedMicros: lot.usedMicros,
          expiredMicros: lot.expiredMicros,
          expiresAt: lot.expiresAt === null ? null : new Date(lot.expiresAt),
          createdAt: new Date(lot.createdAt),
        } satisfies CreditLot;
      });
    },
  };
}
