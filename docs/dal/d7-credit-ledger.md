# D7 credit ledger

## DynamoDB: `usage_cap_changed` audit event

On Postgres `setModelCreditCap` writes a `usage_cap_changed` row to `billing_audit_events` in the same transaction as the cap change.

On DynamoDB (`CREDIT_LEDGER_MODE=dal`, `DB_BACKEND=dynamodb`) `CreditLedgerStore.setUserCap` now does the same: the cap item update and an audit item are one `TransactWriteItems`, so a change never lands without its record, and a lost race (the committed counter moved) retries both.

Key design (`credit-ledger-store.dynamodb.cap.ts`):

- Audit item: `pk = SYS#CreditCapAudit#<userId>`, `sk = E#<createdMs, 15 digits>#<uuid>`. A forward query of the partition lists a user's cap changes oldest first.
- Attributes: `kind = usage_cap_changed`, `userId`, `previousMicros` (null when none), `capMicros` (null when cleared), `by = operator`, `createdAt` (epoch ms).
- A refused cap (negative or over $10,000) throws before any write, so it leaves no event.

This closes the go-live blocker recorded in `docs/dal-inventory.md` for this combination. No secrets are involved.
