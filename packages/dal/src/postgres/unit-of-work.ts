import type { Db, Prisma } from "@rakazo/db";
import { withTransactionRetry } from "@rakazo/db";
import type { UnitOfWork } from "../types.js";

/** A Prisma interactive transaction, retried on serialization conflicts like the rest of the app. */
export function createPostgresUnitOfWork(db: Db): UnitOfWork<Prisma.TransactionClient> {
  return {
    run: (work) => withTransactionRetry(() => db.$transaction((tx) => work(tx))),
  };
}
