# D6 routines: DynamoDB go-live blockers (#25)

Behind `DAL_ROUTINES_APPROVALS` with `DB_BACKEND=dynamodb`. Postgres is unchanged. No secrets are involved.

## 1 and 2: the run guard (`removeIf`) and the quiet filter (`listEnded`)

The DynamoDB `RoutineStore` no longer asks a `runActivity` loader. The routine item carries two counters that the run lease store keeps (`routines/routine-run-activity.ts`):

- `busyRuns`: runs queued, leased or running. `RunLeaseStore.create` with a `routineId` writes the run and adds one in one `TransactWriteItems`; `cancel` and a `release` to completed or failed take one off afterwards (a crash in between leaves the count too high, which blocks a delete and never allows a wrong one).
- `runTouchedAt` (epoch ms): when a run of the routine last started or finished.

Both counters bump the item's version `v`. `removeIf` reads the item, applies the guard (`statuses` against `busyRuns`, `updatedAfter` against `runTouchedAt`) and deletes with `v = :seen`, so a run that starts or ends after the read fails the delete and the loop re-reads. The check and the delete are atomic. Routine writes (`update`, `advance`) rewrite the item and carry the counters over. `listEnded({ quiet })` applies the same guard to the index rows; the index is eventually consistent, so it only narrows the sweep and `removeIf` decides.

`missingLoaders` is now `pausedSpaces` and `spacesOf` only, and the registry provides both, so `routineStoresFor` starts on DynamoDB.

Limits: the lease protocol knows queued, leased and running. A status it does not store (`waiting_input`, `waiting_takeover`) only counts once the run store (D1) holds it; until runs are created through `RunLeaseStore` with their `routineId`, the counters stay zero on a DynamoDB-only deployment.

## 3: the Space item

`space pause` and `space resume` (`apps/api/src/cli/admin/space-pause.ts`) now call `mirrorSpacePaused`, which writes the Space item (`T#<space>#Space#<space>`) through `SpaceStateStore.setPaused` when `DAL_ROUTINES_APPROVALS` is on and `DB_BACKEND=dynamodb`. Otherwise it does nothing. Pausing an already paused Space writes again, which repairs a missing item. The Space row in Postgres stays the source for the rest of the command until D4 (Spaces) moves.
