import { randomUUID } from "node:crypto";
import type { Db } from "@rakazo/db";
import type { AccountRecord, AccountStore } from "./account-store.js";

const record = (row: AccountRecord): AccountRecord => ({
  id: row.id,
  userId: row.userId,
  accountId: row.accountId,
  providerId: row.providerId,
  accessToken: row.accessToken,
  refreshToken: row.refreshToken,
  idToken: row.idToken,
  accessTokenExpiresAt: row.accessTokenExpiresAt,
  refreshTokenExpiresAt: row.refreshTokenExpiresAt,
  scope: row.scope,
  password: row.password,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const defined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Today's behaviour behind the interface: the `account` table. */
export function createPostgresAccountStore(prisma: Pick<Db, "account">): AccountStore {
  return {
    async create({ id, ...input }) {
      const row = await prisma.account.create({
        data: { ...defined(input), id: id ?? randomUUID() } as Parameters<
          typeof prisma.account.create
        >[0]["data"],
      });
      return record(row);
    },
    async get({ userId, id }) {
      const row = await prisma.account.findFirst({ where: { id, userId } });
      return row ? record(row) : null;
    },
    async listForUser({ userId }) {
      const rows = await prisma.account.findMany({ where: { userId }, orderBy: { id: "asc" } });
      return rows.map(record);
    },
    async update({ userId, id, changes }) {
      const done = await prisma.account.updateMany({
        where: { id, userId },
        data: defined(changes),
      });
      if (done.count === 0) return null;
      const row = await prisma.account.findFirst({ where: { id, userId } });
      return row ? record(row) : null;
    },
    async remove({ userId, id }) {
      const done = await prisma.account.deleteMany({ where: { id, userId } });
      return done.count > 0;
    },
  };
}
