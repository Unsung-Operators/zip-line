# Credit ledger on the DAL (D7, #26, part 3)

Status: implemented in this PR (Postgres and DynamoDB stores, shared contract tests). "As built" below lists where the code differs from the first design.

The ledger is the model-credit entries (purchases, reservations, settlements, expiry), the lots that carry each grant's expiry, and the reservation flow that moves the wallet balance. Today it is `packages/db/src/billing/model-credits.ts` and `model-credit-lots.ts` on Prisma, with `FOR UPDATE` on `model_credit_accounts` and triggers that journal every change into `billing_audit_events`. The wallet's funding fields moved in part 2 (`CreditWalletStore`, #79); this part moves the money.

## Store

`CreditLedgerStore` (`packages/dal/src/billing/credit-ledger-store.ts`), registered like the wallet store for `postgres` and `dynamodb`:

- `reserve({ organizationId, amountMicros, callId, attribution, now })` returns the reservation id; the same `callId` returns the same reservation (attribution or funding snapshot changes are errors, as today); throws `CreditsExhaustedError` when the spendable balance is short.
- `settle(reservationId, costMicros | null, { reconcile, now })`: `null` leaves the hold; a final cost resizes the reservation and returns or takes the difference from its lots.
- `addLot({ organizationId, source, amountMicros, expiresAt, now })`: a purchase or grant; idempotent on `source`.
- `expire(organizationId, now)`: moves every due lot's remaining balance to expired.
- Reads: `getEntry`, `listEntries(organizationId, { before, limit })`, `listLots(organizationId)`.

Not in this slice: disputes and refunds (`disputedMicros`, `returnDisputeRepayment`), the Stripe purchase sync, and the reconciler's polling queries. They keep calling the Postgres code until a later part; the interface leaves room for them.

## Feature flag

`CREDIT_LEDGER_MODE` (zip-line env, same pattern as `CREDIT_WALLET_MODE` and `SWEEP_MODE`; not a `RAKAZO_FEATURE_` flag because it picks a backend, not a user-visible feature). Unset or `legacy` (default) keeps today's Prisma code untouched. `dal` routes reserve, settle, lot creation and expiry through the store of `DB_BACKEND`. Documented in `.env.example` and the `rakazo-feature-flags` wiki page. `dal` with `CREDIT_WALLET_MODE` unset is rejected at startup, because both stores must agree on where the balance lives.

## Migrations

Additive only. The Postgres store wraps the existing tables and functions, so no migration is expected. If one is needed (for example an index for the expiry sweep) it is a new `CREATE INDEX IF NOT EXISTS` or nullable column, and nothing is dropped or renamed.

## DynamoDB key layout

Single main table, no new GSI. Everything of one organization shares one partition so a reservation can read its lots with one consistent `Query` and write them in one transaction.

| Item            | `pk`                        | `sk`                                   | Notes                                                                                                                                                                             |
| --------------- | --------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wallet (part 2) | `SYS#CreditWallet#<org>`    | `#`                                    | `balanceMicros`, `v`; the only balance.                                                                                                                                           |
| Entry           | `SYS#CreditLedger#<org>`    | `E#<entryId>`                          | amount (negative for spend), `pending`, `source`, `callId`, attribution, `allocations` (lot sort key and amount), `v`, `createdAt`.                                               |
| Source pointer  | `SYS#CreditSource#<source>` | `#`                                    | `organizationId`, `entryId`; written with `attribute_not_exists(pk)`, so `source` (and `call:<callId>`) stays unique across organizations as the Postgres unique indexes make it. |
| Lot             | `SYS#CreditLedger#<org>`    | `L#<expiryRank>#<createdAtMs>#<lotId>` | `amountMicros`, `availableMicros`, `usedMicros`, `expiredMicros`, `expiresAt`, `v`.                                                                                               |

`expiryRank` is the expiry in epoch milliseconds, zero padded to 15 digits, and `999999999999999` for a lot that never expires. A forward `Query` over `L#` therefore returns lots in exactly the Postgres allocation order (expiry ascending with nulls last, then created, then id). The lots due at `now` are the contiguous range `L#000...` to `L#<rank(now)>~`, so expiry needs no filter scan. A lot's expiry is part of its key; changing it (`resizeCreditLot` with a new expiry) is a delete and put in one transaction.

## Atomicity

Postgres holds `FOR UPDATE` on the account row. DynamoDB has no row lock, so every multi-item change is one `TransactWriteItems` guarded by optimistic conditions on the items it read, retried a bounded number of times on `TransactionCanceledException` with a `ConditionalCheckFailed` reason.

- **Reserve.** Read the wallet (`GetItem`, consistent) and query the open lots (`ConsistentRead`, at most the number the transaction can hold). Compute the allocation in memory (the same expiring-first rule as `allocateCreditLots`). Then one transaction: update the wallet with `balanceMicros >= :amount AND v = :v` (decrement, `v + 1`); put the `S#call:<callId>` pointer and the `E#` entry, both `attribute_not_exists(pk)`; update each touched lot with `availableMicros = :readAvailable` (decrement available, increment used, `v + 1`); put the journal event. A lost race on the wallet or a lot re-reads and recomputes. A lost race on the pointer means the call already has a reservation: return it (after the same attribution checks). Two concurrent reserves can therefore never both spend the same lot balance, and the wallet cannot go negative.
- **Settle.** Read the entry, its lots and the wallet; one transaction updates the entry with `pending = :true AND v = :v` (or `v = :v` for a reconcile, and a no-op when the amount is unchanged), adjusts the touched lots as `returnCreditLots` and `allocateCreditLots` do, applies the difference to the wallet balance, and puts the journal event. Settling twice is a no-op: the second sees `pending = false`.
- **Expire.** Query the due range, then one transaction per batch: each lot moves `availableMicros` to `expiredMicros` with `availableMicros = :readAvailable`, the wallet balance drops by the same total with `v = :v`, and one journal event is written. Expiry racing a reserve on the same lot fails one of the two conditions and that side retries, so a reserved amount is never also expired, and an expired lot is never allocated (the reserve query only keeps lots with `expiryRank` above `rank(now)`, and its lot condition fails if the lot changed).
- **Transaction size.** `TransactWriteItems` allows 100 items. A reserve uses 4 plus the lots it touches, and expiry batches 45 lots. A reserve that would need more lots than fit returns a `CreditLedgerFragmentedError` and the caller runs `expire` and lot compaction first; Postgres stays unbounded. This is the one intentional difference and is covered by a contract test.
- **Balance invariant.** The wallet balance equals the sum of open `availableMicros` (less withheld dispute amounts, out of scope here). Postgres heals drift with `syncLotBalance` and "legacy" lots; DynamoDB never drifts because both move in one transaction, so the store never creates legacy lots on that backend.
- **Not atomic across tables on purpose:** reads (`listEntries`, `listLots`) are single partition queries and may be one transaction behind.

## Contract tests

`packages/dal/src/contract/credit-ledger-contract.ts`, run by `credit-ledger-store.postgres.test.ts` (inside the existing Postgres journeys) and `credit-ledger-store.dynamodb.test.ts` (skipped unless `DYNAMODB_ENDPOINT`, which the unit shards and process job set on main in `.github/workflows/test-suites.yml`). Same file, same cases, so a divergence fails one backend only:

1. Reserve debits the wallet and the earliest-expiring lot first; lots with equal expiry go by created, then id.
2. Reserve with a short balance throws `CreditsExhaustedError` and changes nothing (wallet, lots, entries).
3. Reserve with the same `callId` is idempotent; changed attribution or usage snapshot is rejected; another organization's call id is rejected.
4. Settle to a lower cost returns to the lots that funded it, newest allocation first; to a higher cost takes more; `null` cost keeps the hold; settling twice changes nothing.
5. Expired value is not returned by a later settle (the lot stays expired).
6. `addLot` is idempotent on `source`.
7. `expire` moves due lots to expired, lowers the balance by the same amount, and leaves non-expiring lots alone.
8. Concurrency: N parallel reserves for a balance that fits K of them succeed exactly K times and the balance never goes negative; parallel reserve and expire on the same lot never double count (balance equals the sum of available lots afterwards).
9. Invariant check after every case: wallet balance equals the sum of open lots.
10. Fragmentation: more lots than a transaction holds gives `CreditLedgerFragmentedError` on DynamoDB (the Postgres case asserts the success path; the divergence is declared in the contract options).
11. Listing: entries come newest first with a limit and a `before` cursor; `getEntry` finds purchases, reservations and `expiry:<lot>` entries.

Plus unit tests for the key builders (`expiryRank` ordering, null expiry last).

## Rollout

Flag off by default, so merging changes nothing. `dal` is tried on a non-production stage first; the Postgres store means `CREDIT_LEDGER_MODE=dal` on `DB_BACKEND=postgres` is also a safe canary.

## Open questions

- Reserve cap per transaction (90 lots as built; expiry batches 45): enough for the lot counts seen in production?
- Disputes and refunds as a part 4, or fold them in here?

## As built

- **Ids.** A DynamoDB entry id is `<org>|<createdMs>|<local id>`, so `getEntry` and `settle` need no index: the organization and the sort key `E#<createdMs>#<local id>` come out of the id. Entries therefore list newest first with one backwards `Query`. A lot's id is its purchase entry's id, as in Postgres. The call id and the source are looked up through the global pointer, so a repeated call finds its reservation.
- **Concurrency control.** Lots and entries carry `v`; every lot or entry a transaction rewrites is conditional on the `v` it read. The wallet is moved with `ADD` (and `balanceMicros >= :amount` for a reserve), so the balance equals the sum of open lots by construction: it changes by exactly the change in `availableMicros` of the lots in the same transaction.
- **Reserve** puts the wallet update, the pointer, the entry and each touched lot (3 plus lots, at most 90 lots, `CreditLedgerFragmentedError` beyond). **Settle** returns newest allocation first, takes more from the open lots, and expires value returned to a lapsed lot at once (its `expiry:<lot>` entry is updated in the same transaction). **Expire** reads the due key range and writes 45 lots per transaction, each with its expiry entry.
- **Journal.** No separate journal item is written yet: the entries are the record, and the Postgres triggers keep journalling Postgres. The journal returns with the billing audit part (the contract case for it is dropped).
- **Postgres.** The store calls the existing account lock, allocation and expiry code through micro-dollar entry points added next to the USD ones in `packages/db/src/billing/model-credits.ts` (`reserveModelCreditMicros`, `settleModelCreditMicrosTx`, `addModelCreditLot`); the USD functions delegate to them, so legacy behaviour is unchanged. `expireModelCredits` now returns the micros it expired. No migration.
- **Flag.** `CREDIT_LEDGER_MODE=dal` makes `apps/api` resolve the store at startup and refuses it without `CREDIT_WALLET_MODE=dal`. The callers (model-credit observer, paid-service tools, usage settlement) use the store when the flag is `dal` (see "Callers"); the other Prisma users of the ledger (credit purchases and sync, the reconciler, the grant, the admin CLIs) move in a later part.

## Callers (part 3b)

`apps/api` calls `useCreditStores({ wallet, ledger })` at startup with the store of each flag that is `dal`; unset keeps every call on the Prisma code. `packages/adapters/src/models/credits/credit-calls.ts` holds the switch:

- **Model-credit observer** (`hostedModelCreditObserver`): wallet read (`CreditWalletStore.ensure`), reserve, receipt, provider request id and first grant spend go through the stores.
- **Paid-service tools**: reserve and receipt.
- **Usage settlement** (`recordUsage`): the usage record stays in its Prisma transaction; the credit entry is read and settled on the ledger **after** that transaction commits, because the ledger may be in another database. A failed settle leaves the entry pending and the usage stored; the reconciler's next `recordUsage` with `reconcile` settles it, as for any call whose settle did not happen.
- Store additions for this: `getEntryByCall`, `lotOfSource`, `recordReceipt`, `setProviderRequestId`, `setReconciliation` on the ledger, `claimGrantSpent` on the wallet; entries carry `providerRequestId` and `reconciliationState`. A DynamoDB reserve starts the entry `pending` with a `nextReconcileAt` five minutes out, as Postgres does.
- Not yet on the stores: the grant, and the admin CLIs. The per-user cap is on the store (below). The reconciler moved in part 4 (below).

## Reconciler (part 4)

`createModelCreditReconciler` takes the ledger store (`ledger`, read on every tick from `credit-calls.ts`, so it follows `CREDIT_LEDGER_MODE=dal` once the API configured the stores). With a store it no longer reads Prisma entries or lots:

- **Expiry sweep:** `listOrganizationsWithDueLots(now, limit)`, then `expire(org, now)`.
- **Stuck calls:** `listDueReconciliations(now, limit)` returns pending calls whose `nextReconcileAt` has passed, earliest first. `claimReconciliation({ id, revision }, until)` takes one: it counts an attempt, moves the next look to `until`, and is false when the entry changed since it was read (`revision`: `auditRevision` on Postgres, `v` on DynamoDB) or is no longer pending. Two reconcilers never settle the same call.
- **Result:** `setReconciliation(id, { state: "complete" | "pending" | "needs_review", nextReconcileAt, onlyIfPending: true })`, so a late write cannot undo a call that finished meanwhile. Receipts of a tariff-priced recovery go through `recordReceipt`; settlement still goes through `recordUsage` (which settles on the ledger after its usage transaction).
- **Balance audit:** the hourly check of the wallet against `billing_audit_events` runs only when `ledger.journalled` (Postgres: triggers journal every change). DynamoDB writes no journal yet; its wallet equals the sum of open lots by construction (see "As built").
- **Runs:** with `CREDIT_LEDGER_MODE=dal` the reconciler reads the call's run (to tell a user stop from a deploy) through `RunLeaseStore.getOutcome`: `cancelled` with no `error` is a user stop, `cancelled` with an `error` a system cancel. `RunLeaseStore.cancel` writes it (DynamoDB: `status`, `error` on the run item, no new index). A call without a `spaceId` cannot be looked up and is treated like a deleted run, the conservative full-rate count.
- **Entries gain** `reconciliationAttempts`, `nextReconcileAt` and `revision`.

### DynamoDB layout (no new index, no migration)

The two lists reuse the sparse `gsi1` of the main table, written only while the item belongs on the list:

| Item  | `gsi1pk`              | `gsi1sk`                     | On the list while                                      |
| ----- | --------------------- | ---------------------------- | ------------------------------------------------------ |
| Entry | `SYS#CreditReconcile` | `<nextReconcileAtMs>#<id>`   | `reconciliationState = pending` and a next look is set |
| Lot   | `SYS#CreditLotDue`    | `<expiryRank>#<org>#<lotSk>` | it expires and `availableMicros > 0`                   |

Reserve, `setReconciliation`, `claimReconciliation`, lot creation and every lot update keep them in step. The index is eventually consistent, so `listDueReconciliations` reads each listed call again (consistent) and drops the ones no longer due; `expire` is the consistent read for lots. Entries and lots written before this part are not on the lists; nothing on DynamoDB has run credits yet (the reconciler was what blocked go-live).

## Credit purchases (part 5)

`beginPurchaseRead(org)`, `reconcilePurchase(org, purchase, { read, now })` and `finishPurchaseRead(org, read)` carry the Stripe purchase sync; `syncCreditPurchasesOnLedger` is the shared flow (number the read, apply each payment, retire the read). `apps/api/src/billing/credit-stores.ts` routes `syncProviderCreditPurchases` (billing pull), and `reconcileCreditGrant` (access-grant credits, referral rewards) to the store when `CREDIT_LEDGER_MODE=dal`; unset keeps `syncCreditPurchases` / `reconcileCreditPurchase` on Prisma. Cents become micros at 10,000.

Semantics (identical on both backends, one shared contract suite): a payment id grants once (`purchase:<id>` source) and replay changes nothing; a refund or lost dispute lowers the ceiling for good; an open dispute holds `disputedCents`, which comes back if the dispute is won. If the held credits were already spent, the lot owes the difference: other lots are charged (remembered on the purchase entry) and give it back when the dispute is won. A period that already ended lapses at once. Reads: a read older than the one that last changed the purchase, or than a read that finished, is skipped.

DynamoDB (no new index, no migration): the purchase is the usual pointer, entry and lot (one transaction, wallet moved by the change of the lots' `availableMicros`); the entry also keeps `disputedMicros`, `purchaseRead`, `lotSk` and the charged `allocations`. Read numbering is one item `SYS#CreditPurchaseRead#<org>` (`started`, `applied`); a reconcile carries a condition check on it, so a read cannot apply after a newer one finished. A payment first granted without a service period gets one when a later sync carries `expiresAt`, as on Postgres (a period already set is never changed there either). The lot key holds the expiry it was created with and spent value refers to the lot by that key, so the key stays: one conditional update of the lot (version-checked, in the same transaction as the amount change) sets the `expiresAt` attribute and the due-index entry, and a period already past lapses the credits at once. Because the key still ranks the lot with the never-expiring ones, a reserve spends it after lots with earlier expiries (never overspends, but its credits can lapse unspent), and the expiry sweep also queries the never-expiring key range with a filter on `expiresAt`.

## Per-user cap

`CreditLedgerStore.setUserCap(userId, micros | null)` and `userCapStatus(userId)`; `reserve` of a capped user fails with `MODEL_CREDIT_CAP_REACHED_ERROR` once committed credits (holds included, across organizations) would pass the cap. Postgres wraps `model_credit_cap` (cap on the user row, user lock, journal sum). DynamoDB keeps one item per user, `SYS#CreditUserCap#<userId>`: `committedMicros` (added to by every reserve and settlement in the same transaction as the entry, so it survives deleted entries) and, while capped, `capMicros` and `remainingMicros`. Conditions cannot add numbers, so a reserve is `remainingMicros >= amount` on that item; setting the cap writes `remainingMicros = cap - committed` conditioned on the counter not having moved. No new index, no migration, no new flag (`CREDIT_LEDGER_MODE=dal`). Settlements may take a user past the cap (as on Postgres); only reserves are refused. DynamoDB writes no `usage_cap_changed` audit event yet (no journal). The operator CLI still uses Prisma (admin CLIs PR).
