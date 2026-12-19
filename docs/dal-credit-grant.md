# Credit grant on the DAL (D7, #26): design note

Status: proposal, no code. Review before the grant PR. Written against main `9960f8fb3`.

## What the grant does today

`grantModelCredit` (`packages/db/src/billing/model-credit-grant.ts`) gives an own-key (`byok`) organization one $2 credit, once. It is called from one place: the `email.lifecycle` job for kind `model-credit` (`packages/adapters/src/email/lifecycle-email.ts`), which sends the "you have a credit" mail only if the grant is `granted` or `already-granted`.

In one Postgres transaction, after locking the credit account and billing rows, it:

1. Returns `already-granted` if the entry `grant:<org>` exists and the owner has `modelCreditGrantedAt` set, else `ineligible`.
2. Checks eligibility: billing exists, `hasBillingAccess(status)`, not `cancelAtPeriodEnd`, no `creditAmountCents` (a credit plan), the account `mode` is `byok`, and the user holds an owner role in the organization.
3. Claims the owner: `UPDATE users SET modelCreditGrantedAt = now WHERE id = ? AND modelCreditGrantedAt IS NULL` (one grant per person across organizations).
4. Writes entry, lot (`grant:<org>`, same id for entry, lot and source) and the account balance, then repays any negative balance from the lot (`syncLotBalance`).

Two smaller readers sit next to it: `holdsUnspentCreditGrant` (model-roles: is some grant left) and `claimFirstGrantSpend` (first spend, once). The second is already on the stores (`claimGrantSpent`, #84); the first is `lotOfSource` plus the account mode, also on the stores.

## The problem

Step 2 reads four tables the DAL does not own: billing, organization, membership and user. Step 3 writes the user row. On DynamoDB these live in other stores, and nothing can lock across them.

## Proposal

Split the decision from the write. The caller decides eligibility; the store makes the write atomic and idempotent.

### Store method

`CreditLedgerStore.grantOnce({ organizationId, ownerUserId, amountMicros, now })` returns `granted | already-granted | owner-already-granted`.

It does, in one transaction:

- **Postgres:** the existing statements minus the eligibility reads: lock the account, find `grant:<org>`, claim `modelCreditGrantedAt`, write entry, lot and balance, repay debt. Behaviour is the same as today for the write.
- **DynamoDB:** one `TransactWriteItems` with
  - the source pointer `grant:<org>` (the usual unique pointer, so one grant per organization),
  - an owner claim item `SYS#CreditGrantOwner#<userId>` with `attribute_not_exists` (one grant per person, replacing the `modelCreditGrantedAt` column),
  - the entry, the lot and the account balance update, exactly as `receipt` and purchase grants do.
    A retry with the same organization and owner reads the pointer and the owner claim and returns `already-granted`; a different organization for the same owner returns `owner-already-granted`.
- Debt repayment uses the same lot-sync step as purchases (#88), so no new mechanism.

`already-granted` for "the owner it was given to" versus `ineligible` for "someone who took the organization over" maps to: the owner claim item stores the organization id, and the store compares it.

### Eligibility moves to the caller

Today's checks become a function `creditGrantEligibility(facts)` in `packages/adapters/src/billing`, fed by facts read through whatever backend serves them:

| Fact                                                     | Postgres                | DynamoDB                                                |
| -------------------------------------------------------- | ----------------------- | ------------------------------------------------------- |
| billing status, `cancelAtPeriodEnd`, `creditAmountCents` | `billing_accounts`      | the billing store, once one exists (see open questions) |
| account `mode` is `byok`                                 | `CreditWalletStore.get` | same store                                              |
| user is an owner of the organization                     | membership              | `SpaceMembershipStore` / organization membership        |

The lifecycle job already loads the recipient and checks the owner role (`recipient()`), so the owner check is not new work.

### What we give up on DynamoDB

On Postgres the billing row is locked during the grant, so a cancellation cannot land between the check and the write. On DynamoDB it can. The worst outcome is one $2 grant to an organization that cancels in the same second. I propose to accept that: the amount is small, it is one per person, and it expires like any lot. The alternative (a conditional check on the billing item inside the grant transaction) needs billing on the DAL and can be added then.

## Flags and migrations

- No new flag: `CREDIT_LEDGER_MODE=dal` selects the store path in `lifecycle-email.ts`; unset or `legacy` keeps `grantModelCredit` unchanged.
- No migration. `users.modelCreditGrantedAt` stays; Postgres keeps writing it. The DynamoDB owner claim item is new data under the existing table.

## Tests

Shared contract cases on both backends: grants once; retry is `already-granted`; two organizations for one owner give one grant; two owners for one organization give one; a parallel `grantOnce` race gives one; a negative balance is repaid from the grant; the grant expires and is spent in order like other lots. Eligibility gets plain unit tests with facts as input, no database.

## Baseline

`lifecycle-email.ts` stays in `no-direct-prisma.baseline.json` (it still reads the user and sends mail through Prisma). `model-credit-grant.ts` stays until the legacy path is retired.

## Open questions

1. **Billing facts on DynamoDB.** There is no billing store. Options: (a) the grant PR adds a small read-only `BillingStatusStore` (`status`, `cancelAtPeriodEnd`, `creditAmountCents` per organization); (b) the grant stays Postgres-only until billing moves. I recommend (a) because billing sync already writes these fields.
2. **`modelCreditGrantedAt` on DynamoDB users.** The owner claim item replaces it; confirm nothing else reads the column (a search of main finds only `model-credit-grant.ts` and its test).
3. **Amount.** Stays a constant ($2) in the caller and is passed in, so the store has no policy.
