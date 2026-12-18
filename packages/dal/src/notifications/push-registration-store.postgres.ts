import type { Db, Prisma } from "@rakazo/db";
import { runAsSystem, withTransactionRetry } from "@rakazo/db";
import type { PushRegistrationStore } from "./push-registration-store.js";
import { PushSessionEndedError } from "./push-registration-store.js";

/** Same lock keys as before the store existed, so a release still running the old code excludes this one. */
const lock = (tx: Prisma.TransactionClient, namespace: string, key: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${namespace}:${key}`}, 0))::text`;

async function requireLiveSession(tx: Prisma.TransactionClient, userId: string, sessionId: string) {
  // Locks the session against deletion until the registration commits, so a late registration
  // after sign-out cannot publish a token even when its request authenticated earlier.
  const sessions = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "session" WHERE id = ${sessionId} AND "userId" = ${userId}
    AND "expiresAt" > CURRENT_TIMESTAMP FOR UPDATE`;
  if (!sessions.length) throw new PushSessionEndedError();
}

/** Today's behaviour behind the interface: `push_registrations` and `call_push_devices`. */
export function createPostgresPushRegistrationStore(
  prisma: Pick<Db, "$transaction" | "pushRegistration" | "callPushDevice">,
): PushRegistrationStore {
  const tx = <T>(purpose: string, work: (tx: Prisma.TransactionClient) => Promise<T>) =>
    runAsSystem(purpose, () => withTransactionRetry(() => prisma.$transaction(work)));

  return {
    async list(userId) {
      const rows = await runAsSystem("load an account's notification devices", () =>
        prisma.pushRegistration.findMany({ where: { userId } }),
      );
      return rows.map((row) => ({
        tokenDigest: row.tokenDigest,
        sessionId: row.sessionId,
        ciphertext: row.ciphertext,
        presentation: row.presentation === "android_sender" ? "android_sender" : null,
      }));
    },

    register({ userId, tokenDigest, sessionId, ciphertext, presentation, mode }) {
      return tx("register or import a notification device", async (tx) => {
        // Account locks serialize sign-out/replacement; token locks serialize device handover.
        // Keep advisory acquisition ordered; row-lock conflicts during handover are retried.
        await lock(tx, "push-token", tokenDigest);
        await lock(tx, "push-user", userId);
        // Legacy files are weaker evidence than any existing database registration.
        // Use the same locks as live registration so the check and insert are atomic.
        if (
          mode === "import" &&
          (await tx.pushRegistration.findFirst({
            where: { OR: [{ userId }, { tokenDigest }] },
            select: { userId: true },
          }))
        )
          return false;
        await requireLiveSession(tx, userId, sessionId);
        const data = { ciphertext, sessionId, presentation: presentation ?? null };
        if (mode === "import")
          await tx.pushRegistration.create({ data: { userId, tokenDigest, ...data } });
        else {
          // A device's token belongs to one account, and one session is one device,
          // so a rotated token replaces the session's previous one.
          await tx.pushRegistration.deleteMany({
            where: {
              OR: [
                { tokenDigest, userId: { not: userId } },
                { userId, sessionId, tokenDigest: { not: tokenDigest } },
              ],
            },
          });
          await tx.pushRegistration.upsert({
            where: { userId_tokenDigest: { userId, tokenDigest } },
            create: { userId, tokenDigest, ...data },
            update: data,
          });
        }
        return true;
      });
    },

    async remove(userId, tokenDigest) {
      await tx("remove an account's notification devices", async (tx) => {
        await lock(tx, "push-user", userId);
        await tx.pushRegistration.deleteMany({
          where: { userId, ...(tokenDigest ? { tokenDigest } : {}) },
        });
      });
    },

    async listDevices(userId) {
      const rows = await runAsSystem("load the call owner's devices", () =>
        prisma.callPushDevice.findMany({ where: { userId } }),
      );
      return rows.map((row) => ({
        id: row.id,
        sessionId: row.sessionId,
        ciphertext: row.ciphertext,
      }));
    },

    async saveDevice({
      userId,
      id,
      sessionId,
      incomingExpoTokenDigest,
      incomingVoipTokenDigest,
      prepare,
    }) {
      await tx("register a call notification device", async (tx) => {
        // Locks are taken in sorted key order so concurrent registrations never deadlock.
        await lock(tx, "push-device", id);
        if (incomingExpoTokenDigest) await lock(tx, "push-expo", incomingExpoTokenDigest);
        await lock(tx, "push-user", userId);
        if (incomingVoipTokenDigest) await lock(tx, "push-voip", incomingVoipTokenDigest);
        await requireLiveSession(tx, userId, sessionId);
        const existing = await tx.callPushDevice.findUnique({ where: { id } });
        const write = await prepare(existing?.userId === userId ? existing.ciphertext : undefined);
        // One physical push token has one owner, even after reinstall or account handover.
        const duplicates = [
          ...(write.expoTokenDigest ? [{ expoTokenDigest: write.expoTokenDigest }] : []),
          ...(write.voipTokenDigest ? [{ voipTokenDigest: write.voipTokenDigest }] : []),
        ];
        if (duplicates.length)
          await tx.callPushDevice.deleteMany({ where: { id: { not: id }, OR: duplicates } });
        const data = {
          userId,
          sessionId,
          ciphertext: write.ciphertext,
          expoTokenDigest: write.expoTokenDigest,
          voipTokenDigest: write.voipTokenDigest,
        };
        await tx.callPushDevice.upsert({ where: { id }, create: { id, ...data }, update: data });
      });
    },

    async amendDevice({ userId, id, amend }) {
      await tx("remove an invalid call notification token", async (tx) => {
        // Serialized with registration: concurrent invalidations each apply to the latest row.
        await lock(tx, "push-device", id);
        const row = await tx.callPushDevice.findUnique({ where: { id } });
        if (row?.userId !== userId) return;
        const change = await amend(row.ciphertext);
        if (change.kind === "keep") return;
        if (change.kind === "delete") {
          await tx.callPushDevice.deleteMany({ where: { id, userId } });
          return;
        }
        await tx.callPushDevice.updateMany({
          where: { id, userId },
          data: {
            ciphertext: change.write.ciphertext,
            voipTokenDigest: change.write.voipTokenDigest,
            expoTokenDigest: change.write.expoTokenDigest,
          },
        });
      });
    },

    async endSession(userId, sessionId, nextSessionId) {
      await tx("revoke or retarget a session's notification registration", async (tx) => {
        await lock(tx, "push-user", userId);
        const where = { userId, sessionId };
        // Password changes may retarget a live installation; sign-out revokes both transports.
        if (!nextSessionId) await tx.callPushDevice.deleteMany({ where });
        if (nextSessionId) {
          const session = await tx.session.findFirst({
            where: { id: nextSessionId, userId, expiresAt: { gt: new Date() } },
            select: { id: true },
          });
          if (!session) {
            await tx.callPushDevice.deleteMany({ where });
            await tx.pushRegistration.deleteMany({ where });
            return;
          }
          await tx.callPushDevice.updateMany({ where, data: { sessionId: nextSessionId } });
          await tx.pushRegistration.updateMany({ where, data: { sessionId: nextSessionId } });
        } else await tx.pushRegistration.deleteMany({ where });
      });
    },
  };
}
