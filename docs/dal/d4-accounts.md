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

## Part 2: spaces, membership and the first workspace

`SPACE_DIRECTORY_MODE=dal` with `DB_BACKEND=dynamodb` keeps spaces and memberships in the DynamoDB
table. Unset or `legacy` is unchanged (PostgreSQL). It is separate from `AUTH_STORE_MODE` so each can
be turned on and rolled back alone; turn both on for a DynamoDB-only sign-in.

`SpaceDirectoryStore` (`packages/dal/src/spaces/space-directory-store*.ts`, DynamoDB only) has three
calls:

- `hasMembership(userId)`: one Query on `gsi1`, `Limit 1`.
- `open({ userId, spaceId?, organizationId? })`: the Space a request acts in and whether it is paused.
  With a Space id it is that Space or nothing (not a member). Without, it Queries the user's Spaces,
  BatchGets the Space items, skips Spaces being deleted and picks with `pickOpenedSpace`: unpaused
  first, then the organization's default Space, then the oldest, then the lowest id. This is the
  order PostgreSQL uses.
- `provisionPersonal({ userId, spaceId, name, slug })`: creates the personal organization (its slug
  claim makes concurrent calls converge on one), then the default Space item and the owner's member
  item with `UpdateItem ... if_not_exists`, so repeating never overwrites a pause or a role.

Items: the Space item (`T#<space>#Space#<space>`, `#`) gains `organizationId`, `name`, `isDefault`,
`createdByUserId`, `createdAt` and `deletingAt`; the member item gains `organizationId` and
`createdAt`. The membership and state stores read the same items and need no change.

Wiring:

- `createAuth` takes `workspaces` (`hasWorkspace`, `provision`) in place of its `spaceMember` lookup
  and `bootstrapUserSpace` on the first sign-in. With it set, page apps (PostgreSQL only) are not
  revoked or moved by session hooks.
- `requestSessions` takes `directory`; `directoryMembership` replaces `requireMembershipStatus`,
  using the session's pinned organization when it has one. The pause check comes from the same read.
- `apps/api/src/auth/workspaces.ts` builds both from the DAL.

Not done, so sign-in still touches PostgreSQL in these places:

- first-account setup, the CLI owner bootstrap and messaging inbound (`bootstrapUserSpace`);
- the session's "recent organization" pin: with no pin the best Space is opened on each request;
- SCIM, passkey and phone pairing helpers, and `revokeUnprovenCredentials`;
- the personal memory document and notification preference rows that PostgreSQL bootstrap creates;
- writes for new Spaces, members, invitations and bots from the API (next D4 part).

No secret values appear in the code or here; the only names are `SPACE_DIRECTORY_MODE`,
`AUTH_STORE_MODE`, `DB_BACKEND` and `DYNAMODB_TABLE`.
