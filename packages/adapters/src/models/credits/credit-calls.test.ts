import { MODEL_CREDITS_EXHAUSTED_ERROR } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimGrantSpend,
  recordCreditReceipt,
  reserveCredit,
  useCreditStores,
} from "./credit-calls.js";

const ledger = {
  reserve: vi.fn(),
  settle: vi.fn(),
  recordReceipt: vi.fn(),
  getEntry: vi.fn(),
  setReconciliation: vi.fn(),
  lotOfSource: vi.fn(),
};
const wallet = { claimGrantSpent: vi.fn() };
const prisma = {} as never;

beforeEach(() => {
  vi.resetAllMocks();
  useCreditStores(undefined);
});

describe("credit calls on the DAL", () => {
  beforeEach(() => useCreditStores({ ledger: ledger as never, wallet: wallet as never }));

  it("reserves in micro-dollars and keeps the exhausted error of Prisma", async () => {
    ledger.reserve.mockResolvedValueOnce({ reservationId: "r1" });
    expect(await reserveCredit(prisma, "org", 0.25, { callId: "c", userId: "u" })).toBe("r1");
    expect(ledger.reserve).toHaveBeenCalledWith({
      organizationId: "org",
      amountMicros: 250_000,
      callId: "c",
      attribution: { userId: "u" },
    });
    const exhausted = Object.assign(new Error("short"), { name: "CreditsExhaustedError" });
    ledger.reserve.mockRejectedValueOnce(exhausted);
    await expect(reserveCredit(prisma, "org", 1, {})).rejects.toThrow(
      MODEL_CREDITS_EXHAUSTED_ERROR,
    );
  });

  it("settles a call that never started at zero and asks the reconciler to look now", async () => {
    ledger.getEntry.mockResolvedValue({ reconciliationState: "pending" });
    await recordCreditReceipt(prisma, "r1", {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      usageSource: "not-started",
    } as never);
    expect(ledger.recordReceipt).toHaveBeenCalled();
    expect(ledger.settle).toHaveBeenCalledWith("r1", 0);
    expect(ledger.setReconciliation).toHaveBeenCalledWith("r1", {
      state: "pending",
      nextReconcileAt: expect.any(Date),
    });
  });

  it("keeps a priced receipt pending for usage settlement", async () => {
    await recordCreditReceipt(prisma, "r1", {
      costUsd: 0.1,
      usageSource: "provider-reported",
    } as never);
    expect(ledger.settle).not.toHaveBeenCalled();
  });

  it("claims the grant spend only once the grant lot was drawn on", async () => {
    ledger.lotOfSource.mockResolvedValueOnce({ usedMicros: 0 });
    expect(await claimGrantSpend(prisma, "org")).toBe(false);
    ledger.lotOfSource.mockResolvedValueOnce({ usedMicros: 5 });
    wallet.claimGrantSpent.mockResolvedValueOnce(true);
    expect(await claimGrantSpend(prisma, "org")).toBe(true);
    expect(ledger.lotOfSource).toHaveBeenCalledWith("org", "grant:org");
  });
});
