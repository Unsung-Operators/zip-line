# D4 accounts, sessions and members (#23)

## Part 1: the sign-in library's rows on DynamoDB

`AUTH_STORE_MODE=dal` with `DB_BACKEND=dynamodb` keeps everything the sign-in library stores (users,
sessions, accounts, verification codes, passkeys, API keys, OAuth clients and tokens, SCIM and
organization rows) in the DynamoDB table instead of PostgreSQL. Unset or `legacy` is unchanged:
the library's Prisma adapter. On Postgres the flag changes nothing.

How: `createDynamoAuthAdapter` (`packages/dal/src/identity/auth-adapter.dynamodb.ts`) is a better-auth
adapter, so `createAuth` takes it through the new optional `database` setting and nothing else in the
library changes. The API reads it from the DAL (`AuthDatabaseStore`) in `apps/api/src/app.ts`.

Key design (system items, no tenant; people exist before they have a space):

| Item                                                                                                                                 | Keys                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| A row of any model                                                                                                                   | `pk = SYS#Auth#<model>#<id>`, `sk = #`, fields under `data`, `v` write version |
| List a model                                                                                                                         | `gsi1pk = SYS#AuthModel#<model>`, `gsi1sk = <id>` (rare admin lookups only)    |
| Lookup entry for a unique, indexed or referencing field (`session.token`, `user.email`, `account.userId`, `verification.identifier`) | `pk = SYS#AuthIdx#<model>#<field>#<value lowercased>`, `sk = <id>`             |
| Expiry                                                                                                                               | `ttl` on `session` and `verification` rows (expiry plus seven days)            |

- A lookup by an indexed field is one consistent Query plus one BatchGet. Matching is re-checked on
  the row, so letter case (`mode: insensitive`) and stale entries are harmless.
- Create, update and delete write the row and its lookup entries in one `TransactWriteItems`.
- Update, delete, `consumeOne` and `incrementOne` are conditional on `v`: a writer that loses a race
  re-reads and re-checks its where clause. That keeps one-time codes single use.
- Dates, JSON and arrays are stored as the library's string forms.

No secret values live in this code. Only the names `AUTH_STORE_MODE`, `DB_BACKEND` and
`DYNAMODB_TABLE` are involved.

## Still on Prisma (next D4 parts)

- Sign-in hooks in `packages/auth/src/index.ts` (first space bootstrap, membership lookups,
  page apps, SCIM, passkey and phone pairing helpers).
- Request membership checks (`requireMembershipStatus`, `spacePaused`) in `apps/api/src/auth`.
- Spaces, members, invitations, organizations and bots writes (`apps/api/src/{spaces,bots,account}`).
