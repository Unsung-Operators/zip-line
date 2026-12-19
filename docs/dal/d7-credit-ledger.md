# D7 credit ledger: go-live blockers

## DynamoDB: no `usage_cap_changed` audit event (go-live blocker)

On Postgres `setModelCreditCap` writes a `usage_cap_changed` row to `billing_audit_events` in the same transaction as the cap change, so every operator change of a per-user cap is on record.

With `CREDIT_LEDGER_MODE=dal` and `DB_BACKEND=dynamodb`, `CreditLedgerStore.setUserCap` writes no such event, because DynamoDB has no billing audit journal. Until it does (a journal or an equivalent audit store written in the cap transaction), cap changes there are unaudited, so this combination must not go live. The `model-credit-cap` CLI inherits the gap.
