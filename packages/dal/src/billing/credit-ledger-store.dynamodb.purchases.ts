import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { DynamoWriteSet } from "../dynamodb/unit-of-work.js";
import type { Allocation, Item, Lot } from "./credit-ledger-store.dynamodb.shared.js";
import {
  ATTEMPTS,
  clean,
  entryId,
  LOT_DUE_INDEX,
  ledgerPk,
  lotDueSk,
  lotSortKey,
  named,
  num,
  PURCHASE_READS,
  pad,
  parseEntryId,
  pointerKey,
  readsKey,
  toLot,
} from "./credit-ledger-store.dynamodb.shared.js";
import type { CreditLedgerStore } from "./credit-ledger-store.js";

/** The helpers of the DynamoDB ledger store that the purchase sync shares (see that file). */
export type PurchaseContext = {
  handle: DynamoHandle;
  get(key: Record<string, unknown>): Promise<Item | undefined>;
  pointer(org: string, source: string, message: string): Promise<Item | undefined>;
  openLots(org: string, now: number, amount: number): Promise<Lot[]>;
  allocate(lots: Lot[], amount: number): Allocation[];
  lotsOf(org: string, sks: string[]): Promise<Map<string, Lot>>;
  send(writes: DynamoWriteSet, organizationId: string): Promise<void>;
  lostRace(error: unknown): boolean;
  backoff(attempt: number): Promise<unknown>;
  expiryEntry(writes: DynamoWriteSet, org: string, lot: Lot, expired: number, at: number): void;
  lotUpdate(writes: DynamoWriteSet, org: string, before: Lot, after: Lot): void;
  walletAdd(writes: DynamoWriteSet, org: string, delta: number, minimum?: number): void;
};

/** Credit purchase sync of the DynamoDB ledger store: read numbering and `reconcilePurchase`. */
export function createPurchaseMethods(
  c: PurchaseContext,
): Pick<CreditLedgerStore, "beginPurchaseRead" | "reconcilePurchase" | "finishPurchaseRead"> {
  const { handle, get, pointer, openLots, allocate, lotsOf, send, lostRace, backoff } = c;
  const { expiryEntry, lotUpdate, walletAdd } = c;
  return {
    async beginPurchaseRead(organizationId) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: readsKey(organizationId),
          UpdateExpression: "SET #entity = :entity ADD started :one",
          ExpressionAttributeNames: { "#entity": "entity" },
          ExpressionAttributeValues: { ":entity": PURCHASE_READS, ":one": 1 },
          ReturnValues: "UPDATED_NEW",
        }),
      );
      return { read: num(result.Attributes?.started) };
    },

    async finishPurchaseRead(organizationId, read) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: readsKey(organizationId),
            UpdateExpression: "SET #entity = :entity, applied = :read",
            ConditionExpression: "attribute_not_exists(applied) OR applied < :read",
            ExpressionAttributeNames: { "#entity": "entity" },
            ExpressionAttributeValues: { ":entity": PURCHASE_READS, ":read": read },
          }),
        );
      } catch (error) {
        if (!named(error, "ConditionalCheckFailedException")) throw error;
      }
    },

    async reconcilePurchase(organizationId, purchase, options = {}) {
      const disputedCents = purchase.disputedCents ?? 0;
      if (
        !Number.isSafeInteger(purchase.amountCents) ||
        purchase.amountCents < 0 ||
        !Number.isSafeInteger(disputedCents) ||
        disputedCents < 0
      )
        throw new Error("Invalid credit purchase");
      if (organizationId.includes("|")) throw new Error("Invalid organization id");
      const expiresAt = purchase.expiresAt === undefined ? undefined : new Date(purchase.expiresAt);
      if (expiresAt && !Number.isFinite(expiresAt.getTime()))
        throw new Error("Invalid credit expiration");
      const { read } = options;
      const now = (options.now ?? new Date()).getTime();
      const org = organizationId;
      const source = `purchase:${purchase.id}`;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        if (read !== undefined && read < num((await get(readsKey(org)))?.applied))
          return { grantedMicros: 0 };
        const found = await pointer(org, source, "Credit purchase belongs to another account");
        const entryItem = found
          ? await get({ pk: ledgerPk(org), sk: parseEntryId(found.entryId as string)!.sk })
          : undefined;
        if (found && !entryItem) throw new Error("Credit purchase entry is missing");
        if (read !== undefined && entryItem && read < num(entryItem.purchaseRead))
          return { grantedMicros: 0 };

        // Only what a dispute holds can come back; a refund or a lost dispute lowers the ceiling for good.
        const ceiling = entryItem
          ? num(entryItem.amountMicros) + num(entryItem.disputedMicros)
          : undefined;
        const paid = purchase.amountCents * 10_000;
        const kept = ceiling !== undefined && ceiling < paid ? ceiling : paid;
        const held = disputedCents * 10_000;
        const amountMicros = held < kept ? kept - held : 0;
        const disputedMicros = kept - amountMicros;
        if (!entryItem && kept === 0) return { grantedMicros: 0 };

        const writes = new DynamoWriteSet(handle.table);
        if (read !== undefined)
          writes.check(readsKey(org), {
            expression: "attribute_not_exists(applied) OR applied <= :read",
            values: { ":read": read },
          });

        if (!entryItem) {
          const createdAt = Date.now();
          const local = randomUUID();
          const id = entryId(org, createdAt, local);
          const expires = expiresAt ? expiresAt.getTime() : null;
          const lotSk = lotSortKey(expires, createdAt, id);
          // A purchase whose period has already ended lapses at once, as the expiry sweep would.
          const lapsed = expires !== null && expires <= now;
          const available = lapsed ? 0 : amountMicros;
          writes.put(
            { ...pointerKey(source), entity: "CreditSource", organizationId: org, entryId: id },
            { expression: "attribute_not_exists(pk)" },
          );
          writes.put(
            {
              pk: ledgerPk(org),
              sk: `E#${pad(createdAt)}#${local}`,
              entity: "CreditEntry",
              id,
              organizationId: org,
              source,
              amountMicros,
              disputedMicros,
              pending: false,
              attribution: {},
              allocations: [],
              lotSk,
              ...(read === undefined ? {} : { purchaseRead: read }),
              createdAt,
              v: 1,
            },
            { expression: "attribute_not_exists(pk)" },
          );
          const lot: Lot = {
            sk: lotSk,
            id,
            organizationId: org,
            amountMicros,
            availableMicros: available,
            usedMicros: 0,
            expiredMicros: lapsed ? amountMicros : 0,
            expiresAt: expires,
            createdAt,
            v: 1,
          };
          if (lot.expiredMicros > 0) expiryEntry(writes, org, lot, lot.expiredMicros, createdAt);
          writes.put(
            {
              pk: ledgerPk(org),
              sk: lotSk,
              entity: "CreditLot",
              id,
              organizationId: org,
              amountMicros,
              availableMicros: available,
              usedMicros: 0,
              expiredMicros: lot.expiredMicros,
              expiresAt: expires ?? undefined,
              expirySk: lot.expirySk,
              ...(expires !== null && available > 0
                ? { gsi1pk: LOT_DUE_INDEX, gsi1sk: lotDueSk(pad(expires), org, lotSk) }
                : {}),
              createdAt,
              v: 1,
            },
            { expression: "attribute_not_exists(pk)" },
          );
          if (available > 0) walletAdd(writes, org, available);
          try {
            await send(writes, org);
            return { grantedMicros: amountMicros };
          } catch (error) {
            if (!lostRace(error)) throw error;
            await backoff(attempt);
            continue;
          }
        }

        const lotSk = entryItem.lotSk as string | undefined;
        const lotItem = lotSk ? await get({ pk: ledgerPk(org), sk: lotSk }) : undefined;
        if (!lotItem) throw new Error("Credit purchase lot is missing");
        const lot = toLot(lotItem);
        const delta = amountMicros - num(entryItem.amountMicros);
        // A payment first granted without a service period gets one when a later sync has it, as
        // on Postgres. Spent value refers to the lot by its key, which holds the expiry the lot
        // was created with, so the key stays and only the `expiresAt` attribute and the due-index
        // entry change (one conditional update of the lot). A period that was already set is
        // never changed.
        const lateExpiry = lot.expiresAt === null && expiresAt ? expiresAt.getTime() : null;
        if (delta === 0 && num(entryItem.disputedMicros) === disputedMicros && lateExpiry === null)
          return { grantedMicros: 0 };

        const original = { ...lot };
        const changed = new Map<string, { before: Lot; after: Lot }>();
        const owedOf = (l: Lot) => Math.max(l.usedMicros + l.expiredMicros - l.amountMicros, 0);
        const owedBefore = owedOf(lot);
        lot.amountMicros = amountMicros;
        if (lateExpiry !== null) lot.expiresAt = lateExpiry;
        const owedNow = owedOf(lot);
        let available = Math.max(lot.amountMicros - lot.usedMicros - lot.expiredMicros, 0);
        if (lot.expiresAt !== null && lot.expiresAt <= now) {
          lot.expiredMicros += available;
          available = 0;
        }
        lot.availableMicros = available;
        let walletDelta = available - original.availableMicros;
        changed.set(lot.sk, { before: original, after: lot });

        // Spending a cut grant had already used is charged to other lots and remembered, so
        // winning the dispute gives it back to those lots, each keeping its own expiry.
        const charged = clean((entryItem.allocations ?? []) as Allocation[]);
        if (owedNow > owedBefore) {
          const others = (await openLots(org, now, owedNow - owedBefore)).filter(
            (candidate) => candidate.sk !== lot.sk,
          );
          const before = new Map(others.map((other) => [other.sk, { ...other }]));
          for (const taken of allocate(others, owedNow - owedBefore)) {
            const same = charged.find((c) => c.lotSk === taken.lotSk);
            if (same) same.amountMicros += taken.amountMicros;
            else charged.push(taken);
          }
          for (const other of others) {
            const was = before.get(other.sk)!;
            if (was.usedMicros === other.usedMicros) continue;
            walletDelta += other.availableMicros - was.availableMicros;
            changed.set(other.sk, { before: was, after: other });
          }
        } else if (owedBefore > owedNow) {
          let refund = owedBefore - owedNow;
          const lots = await lotsOf(
            org,
            charged.map((c) => c.lotSk),
          );
          for (let i = charged.length - 1; i >= 0 && refund > 0; i--) {
            const allocation = charged[i]!;
            const stored = lots.get(allocation.lotSk);
            if (!stored) continue;
            const target = changed.get(allocation.lotSk)?.after ?? { ...stored };
            const returned = Math.min(refund, allocation.amountMicros);
            const availableBefore = target.availableMicros;
            target.usedMicros -= returned;
            let back = Math.max(target.amountMicros - target.usedMicros - target.expiredMicros, 0);
            // Value returned to a lapsed lot is expired at once, never spendable again.
            if (target.expiresAt !== null && target.expiresAt <= now) {
              target.expiredMicros += back;
              back = 0;
            }
            target.availableMicros = back;
            walletDelta += back - availableBefore;
            allocation.amountMicros -= returned;
            refund -= returned;
            changed.set(allocation.lotSk, {
              before: changed.get(allocation.lotSk)?.before ?? stored,
              after: target,
            });
          }
        }

        for (const { before, after } of changed.values()) {
          if (after.expiredMicros !== before.expiredMicros)
            expiryEntry(writes, org, after, after.expiredMicros, Date.now());
          lotUpdate(writes, org, before, after);
        }
        writes.update(
          { pk: ledgerPk(org), sk: parseEntryId(entryItem.id as string)!.sk },
          {
            expression:
              "SET amountMicros = :amount, disputedMicros = :disputed, allocations = :allocations" +
              `${read === undefined ? "" : ", purchaseRead = :read"} ADD #v :one`,
            condition: "#v = :v",
            names: { "#v": "v" },
            values: {
              ":amount": amountMicros,
              ":disputed": disputedMicros,
              ":allocations": charged.filter((c) => c.amountMicros > 0),
              ":one": 1,
              ":v": num(entryItem.v),
              ...(read === undefined ? {} : { ":read": read }),
            },
          },
        );
        if (walletDelta !== 0) walletAdd(writes, org, walletDelta);
        try {
          await send(writes, org);
          return { grantedMicros: 0 };
        } catch (error) {
          if (!lostRace(error)) throw error;
          await backoff(attempt);
        }
      }
      throw new Error("Credit purchase sync lost too many races; try again.");
    },
  };
}
