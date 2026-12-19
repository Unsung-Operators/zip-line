import { systemKey } from "../dynamodb/keys.js";

/** What the DynamoDB credit ledger store and its purchase sync share: keys, item shapes, helpers. */
const LEDGER = "CreditLedger";
export const WALLET = "CreditWallet";
const SOURCE = "CreditSource";
export const PURCHASE_READS = "CreditPurchaseRead";
export const ATTEMPTS = 12;
const PAD = 15;
export const NEVER = "9".repeat(PAD);
/** Expiry writes a lot and an expiry entry per lot, plus the wallet. */
export const EXPIRE_BATCH = 45;

export type Item = Record<string, unknown>;
export type Allocation = { lotSk: string; lotId: string; amountMicros: number };
export type Lot = {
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

export const pad = (ms: number) => String(Math.max(0, Math.floor(ms))).padStart(PAD, "0");
export const ledgerPk = (org: string) => systemKey(LEDGER, org);
export const walletKey = (org: string) => ({ pk: systemKey(WALLET, org), sk: "#" });
export const readsKey = (org: string) => ({ pk: systemKey(PURCHASE_READS, org), sk: "#" });
export const pointerKey = (source: string) => ({ pk: systemKey(SOURCE, source), sk: "#" });
/** The sort-key rank of an expiry: its epoch milliseconds, zero padded; the maximum for never. */
export const creditLotRank = (expiresAt: Date | null) =>
  expiresAt ? pad(expiresAt.getTime()) : NEVER;
/**
 * Two sparse `gsi1` lists the reconciler reads: pending calls by their next look
 * (`SYS#CreditReconcile`, `<nextReconcileAtMs>#<id>`) and lots with value left by expiry
 * (`SYS#CreditLotDue`, `<expiryRank>#<lot sort key>`). Both attributes are removed as soon as
 * the item leaves the list, so the index only ever holds work that may be due.
 */
export const RECONCILE_INDEX = "SYS#CreditReconcile";
export const LOT_DUE_INDEX = "SYS#CreditLotDue";
export const reconcileIndex = (nextAt: number, id: string) => ({
  gsi1pk: RECONCILE_INDEX,
  gsi1sk: `${pad(nextAt)}#${id}`,
});
export const lotDueSk = (rank: string, org: string, lotSk: string) => `${rank}#${org}#${lotSk}`;
export const lotSortKey = (expiresAt: number | null, createdAt: number, id: string) =>
  `L#${expiresAt === null ? NEVER : pad(expiresAt)}#${pad(createdAt)}#${id}`;

/** `<org>|<createdMs>|<local>`: the organization and the sort key come out of the id itself. */
export const entryId = (org: string, createdAt: number, local: string) =>
  `${org}|${pad(createdAt)}|${local}`;
export function parseEntryId(id: string): { org: string; sk: string } | null {
  const first = id.indexOf("|");
  const second = first < 0 ? -1 : id.indexOf("|", first + 1);
  if (first <= 0 || second < 0) return null;
  return {
    org: id.slice(0, first),
    sk: `E#${id.slice(first + 1, second)}#${id.slice(second + 1)}`,
  };
}

export const named = (error: unknown, name: string) => (error as { name?: string }).name === name;
export const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;
export const num = (value: unknown) => (typeof value === "number" ? value : 0);

export function checkMicros(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${label}`);
}

export function toLot(item: Item): Lot {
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
