# @rakazo/dal

Data access layer for the serverless epic (#1, #19). Code asks for an operation-level store
(`dal.store(Threads).listOpen(botId)`); `DB_BACKEND=postgres|dynamodb` picks the implementation.
Postgres (default) is the existing Prisma code behind the interface; DynamoDB is new.

- `types.ts`: `Dal`, `Locks`, `UnitOfWork`, store tokens.
- `registry.ts`: `registerStore(token, { postgres, dynamodb })`. Each area adds a file; shared files do not change.
- `postgres/`: `Locks` on the `leases` table (`withLease`), `UnitOfWork` on Prisma transactions.
- `dynamodb/`: key conventions (`keys.ts`, read it first), table shape (`tables.ts`), `Locks` as conditional
  writes with lease expiry, `UnitOfWork` as TransactWriteItems (100-item cap, throws `UnitOfWorkTooLargeError`).
- `contract/`: suites every backend must pass. A store area adds `<area>-contract.ts` and runs it from
  `*.postgres.test.ts` (needs `VERIFY_DATABASE=1`, `DATABASE_URL`) and `*.dynamodb.test.ts` (needs `DYNAMODB_ENDPOINT`).

DynamoDB Local: `docker run -p 8000:8000 amazon/dynamodb-local`, then
`DYNAMODB_ENDPOINT=http://localhost:8000 pnpm vitest run packages/dal`.
Inventory of areas and conversion order: `docs/dal-inventory.md`.

## Entry points

- `createDalFromEnv({ db })` builds the `Dal` for the configured backend (app startup calls it once).
- `createPostgresUnitOfWork(db)` gives `UnitOfWork<Prisma.TransactionClient>`; `createDynamoUnitOfWork(handle)`
  gives `UnitOfWork<DynamoWriteSet>`. Stores use their backend's own `Tx`.
- `LockOptions` is `{ ttlMs, signal? }`; `MAIN_TABLE_SCHEMA` describes the table CDK and `ensureMainTable` create.
