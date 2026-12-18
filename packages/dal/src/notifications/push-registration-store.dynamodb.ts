import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type {
  CallPushDeviceWrite,
  PushRegistrationRecord,
  PushRegistrationStore,
} from "./push-registration-store.js";
import { PushSessionEndedError } from "./push-registration-store.js";

/**
 * Key design. Push registrations belong to an account, not to a space, so every key is `SYS#`.
 * - Account partition `pk = SYS#PushUser#<userId>`: the head item `sk = #` (`v`, bumped by every
 *   write of the account), registrations `sk = Reg#<tokenDigest>` (`sessionId`, `ciphertext`,
 *   `presentation`) and call devices `sk = Dev#<deviceIdDigest>` (`sessionId`, `ciphertext`,
 *   `expoTokenDigest`, `voipTokenDigest`). One Query by prefix lists either kind.
 * - Ownership items, one per physical token or device, which make a token have one owner across
 *   accounts: `SYS#PushToken#<tokenDigest>` (`userId`), `SYS#PushDeviceToken#expo:<digest>` and
 *   `SYS#PushDeviceToken#voip:<digest>` (`userId`, `deviceId`), `SYS#PushDevice#<deviceIdDigest>`
 *   (`userId`). All carry `sk = #`.
 * - Postgres serializes an account with advisory locks. Here a write reads the head `v` and the
 *   items it depends on (all strongly consistent), then commits one TransactWriteItems that
 *   requires the head still to be `v` and bumps it. A writer that lost the race retries from the
 *   reads. Taking a token from another account deletes that account's item and bumps its head, so
 *   its own in-flight write retries too. Ownership items are written with a condition on what was
 *   read (absent, or held by the observed owner), so two accounts cannot both claim one token.
 * - A transaction holds at most 100 items; sign-out and removal work in chunks.
 * Session liveness: Postgres locks the `session` row. The auth session is not on DynamoDB yet, so
 * the backend takes an `isSessionLive` check from its caller. Until sessions are moved, a session
 * that ends between that check and the commit is not excluded (a window of one request).
 */
const ENTITY = "PushRegistration";
const ATTEMPTS = 12;
const CHUNK = 12;

type Item = Record<string, unknown>;
type TransactItem = Record<string, unknown>;
type Key = { pk: string; sk: string };

const userPk = (userId: string) => systemKey("PushUser", userId);
const regSk = (digest: string) => childSortKey("Reg", digest);
const devSk = (id: string) => childSortKey("Dev", id);
const tokenKey = (digest: string): Key => ({
  pk: systemKey("PushToken", digest),
  sk: SELF_SORT_KEY,
});
const deviceTokenKey = (kind: "expo" | "voip", digest: string): Key => ({
  pk: systemKey("PushDeviceToken", `${kind}:${digest}`),
  sk: SELF_SORT_KEY,
});
const deviceOwnerKey = (id: string): Key => ({
  pk: systemKey("PushDevice", id),
  sk: SELF_SORT_KEY,
});
const headKey = (userId: string): Key => ({ pk: userPk(userId), sk: SELF_SORT_KEY });

const transient = (error: unknown) =>
  ["TransactionCanceledException", "TransactionConflictException"].includes(
    (error as { name?: string }).name ?? "",
  );

type DynamoPushRegistrationOptions = {
  /** Whether the session is live. Required because sessions are not stored on DynamoDB yet. */
  isSessionLive: (userId: string, sessionId: string) => Promise<boolean>;
};

export function createDynamoPushRegistrationStore(
  handle: DynamoHandle,
  { isSessionLive }: DynamoPushRegistrationOptions,
): PushRegistrationStore {
  const keyId = (key: Key) => `${key.pk}|${key.sk}`;

  /** The writes of one attempt. A put replaces an earlier delete of the same item. */
  class Writes {
    private readonly items = new Map<string, TransactItem>();
    private readonly heads = new Set<string>();
    constructor(
      private readonly userId: string,
      current: number | undefined,
    ) {
      this.items.set(keyId(headKey(userId)), {
        Update: {
          TableName: handle.table,
          Key: headKey(userId),
          UpdateExpression: "SET entity = :e, v = :next",
          ConditionExpression: current === undefined ? "attribute_not_exists(v)" : "v = :current",
          ExpressionAttributeValues: {
            ":e": ENTITY,
            ":next": (current ?? 0) + 1,
            ...(current === undefined ? {} : { ":current": current }),
          },
        },
      });
      this.heads.add(userId);
    }
    /** Another account lost an item: bump its head so its in-flight write retries. */
    touch(userId: string) {
      if (this.heads.has(userId)) return;
      this.heads.add(userId);
      this.items.set(keyId(headKey(userId)), {
        Update: {
          TableName: handle.table,
          Key: headKey(userId),
          UpdateExpression: "SET entity = :e ADD v :one",
          ExpressionAttributeValues: { ":e": ENTITY, ":one": 1 },
        },
      });
    }
    put(key: Key, attributes: Item, condition?: { expression: string; values?: Item }) {
      this.items.set(keyId(key), {
        Put: {
          TableName: handle.table,
          Item: { ...key, entity: ENTITY, ...attributes },
          ...(condition
            ? {
                ConditionExpression: condition.expression,
                ...(condition.values ? { ExpressionAttributeValues: condition.values } : {}),
              }
            : {}),
        },
      });
    }
    delete(key: Key, condition?: { expression: string; values: Item }) {
      if (this.items.has(keyId(key))) return;
      this.items.set(keyId(key), {
        Delete: {
          TableName: handle.table,
          Key: key,
          ...(condition
            ? {
                ConditionExpression: condition.expression,
                ExpressionAttributeValues: condition.values,
              }
            : {}),
        },
      });
    }
    setSession(key: Key, sessionId: string) {
      this.items.set(keyId(key), {
        Update: {
          TableName: handle.table,
          Key: key,
          UpdateExpression: "SET sessionId = :s",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":s": sessionId },
        },
      });
    }
    /** Deletes a device and the ownership items that point at it. */
    deleteDevice(userId: string, id: string, item: Item) {
      this.delete({ pk: userPk(userId), sk: devSk(id) });
      this.delete(deviceOwnerKey(id));
      for (const kind of ["expo", "voip"] as const) {
        const digest = item[`${kind}TokenDigest`];
        if (typeof digest === "string")
          this.delete(deviceTokenKey(kind, digest), {
            expression: "deviceId = :id",
            values: { ":id": id },
          });
      }
      if (userId !== this.userId) this.touch(userId);
    }
    async commit(): Promise<boolean> {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        await handle.doc.send(
          new TransactWriteCommand({ TransactItems: [...this.items.values()] as never }),
        );
        return true;
      } catch (error) {
        if (transient(error)) return false;
        throw error;
      }
    }
  }

  async function get(key: Key): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: key, ConsistentRead: true }),
    );
    return result.Item;
  }

  async function headVersion(userId: string): Promise<number | undefined> {
    const head = await get(headKey(userId));
    return typeof head?.v === "number" ? head.v : undefined;
  }

  async function children(userId: string, prefix: "Reg" | "Dev"): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": userPk(userId), ":prefix": childSortKey(prefix, "") },
          ExclusiveStartKey: start,
        }),
      );
      found.push(...(result.Items ?? []));
      start = result.LastEvaluatedKey;
    } while (start);
    return found;
  }

  /** Runs `attempt` until its transaction commits against unchanged reads. */
  async function serialized<T>(attempt: () => Promise<{ done: true; value: T } | { done: false }>) {
    for (let i = 0; i < ATTEMPTS; i += 1) {
      const result = await attempt();
      if (result.done) return result.value;
    }
    throw new Error("Push registration write kept conflicting; try again.");
  }

  const toRecord = (item: Item): PushRegistrationRecord => ({
    tokenDigest: String(item.tokenDigest),
    sessionId: String(item.sessionId),
    ciphertext: String(item.ciphertext),
    presentation: item.presentation === "android_sender" ? "android_sender" : null,
  });

  /** Registrations and ownership items of a session or digest, deleted. */
  function deleteRegistration(writes: Writes, userId: string, digest: string) {
    writes.delete({ pk: userPk(userId), sk: regSk(digest) });
    writes.delete(tokenKey(digest), {
      expression: "userId = :u",
      values: { ":u": userId },
    });
  }

  function putDeviceTokens(
    writes: Writes,
    id: string,
    userId: string,
    write: CallPushDeviceWrite,
    observed: Map<string, Item | undefined>,
  ) {
    for (const [kind, digest] of [
      ["expo", write.expoTokenDigest],
      ["voip", write.voipTokenDigest],
    ] as const) {
      if (!digest) continue;
      const seen = observed.get(`${kind}:${digest}`);
      writes.put(
        deviceTokenKey(kind, digest),
        { userId, deviceId: id },
        seen
          ? { expression: "deviceId = :seen", values: { ":seen": String(seen.deviceId) } }
          : { expression: "attribute_not_exists(pk)" },
      );
    }
  }

  return {
    async list(userId) {
      return (await children(userId, "Reg")).map(toRecord);
    },

    register({ userId, tokenDigest, sessionId, ciphertext, presentation, mode }) {
      return serialized<boolean>(async () => {
        const version = await headVersion(userId);
        const [registrations, owner] = await Promise.all([
          children(userId, "Reg"),
          get(tokenKey(tokenDigest)),
        ]);
        if (mode === "import" && (registrations.length > 0 || owner))
          return { done: true, value: false };
        if (!(await isSessionLive(userId, sessionId))) throw new PushSessionEndedError();
        const writes = new Writes(userId, version);
        const otherOwner = owner && owner.userId !== userId ? String(owner.userId) : undefined;
        if (otherOwner) {
          writes.delete({ pk: userPk(otherOwner), sk: regSk(tokenDigest) });
          writes.touch(otherOwner);
        }
        if (mode === "register")
          for (const row of registrations)
            if (row.sessionId === sessionId && row.tokenDigest !== tokenDigest)
              deleteRegistration(writes, userId, String(row.tokenDigest));
        writes.put(
          { pk: userPk(userId), sk: regSk(tokenDigest) },
          {
            tokenDigest,
            sessionId,
            ciphertext,
            presentation: presentation ?? null,
          },
        );
        writes.put(
          tokenKey(tokenDigest),
          { userId },
          owner
            ? { expression: "userId = :seen", values: { ":seen": String(owner.userId) } }
            : { expression: "attribute_not_exists(pk)" },
        );
        return (await writes.commit()) ? { done: true, value: true } : { done: false };
      });
    },

    remove(userId, tokenDigest) {
      return serialized<void>(async () => {
        const version = await headVersion(userId);
        const rows = (await children(userId, "Reg"))
          .filter((row) => tokenDigest === undefined || row.tokenDigest === tokenDigest)
          .slice(0, CHUNK * 2);
        if (!rows.length) return { done: true, value: undefined };
        const writes = new Writes(userId, version);
        for (const row of rows) deleteRegistration(writes, userId, String(row.tokenDigest));
        if (!(await writes.commit())) return { done: false };
        // Another chunk may remain; the next pass reads the account again.
        return rows.length === CHUNK * 2 ? { done: false } : { done: true, value: undefined };
      });
    },

    async listDevices(userId) {
      return (await children(userId, "Dev")).map((item) => ({
        id: String(item.id),
        sessionId: String(item.sessionId),
        ciphertext: String(item.ciphertext),
      }));
    },

    saveDevice({ userId, id, sessionId, prepare }) {
      return serialized<void>(async () => {
        const version = await headVersion(userId);
        const [mine, owner] = await Promise.all([
          get({ pk: userPk(userId), sk: devSk(id) }),
          get(deviceOwnerKey(id)),
        ]);
        const write = await prepare(
          typeof mine?.ciphertext === "string" ? mine.ciphertext : undefined,
        );
        if (!(await isSessionLive(userId, sessionId))) throw new PushSessionEndedError();
        const writes = new Writes(userId, version);
        const otherOwner = owner && owner.userId !== userId ? String(owner.userId) : undefined;
        if (otherOwner) {
          const old = await get({ pk: userPk(otherOwner), sk: devSk(id) });
          if (old) writes.deleteDevice(otherOwner, id, old);
          writes.touch(otherOwner);
        }
        // One physical token has one owner: take it from whichever device holds it.
        const observed = new Map<string, Item | undefined>();
        for (const [kind, digest] of [
          ["expo", write.expoTokenDigest],
          ["voip", write.voipTokenDigest],
        ] as const) {
          if (!digest) continue;
          const held = await get(deviceTokenKey(kind, digest));
          observed.set(`${kind}:${digest}`, held);
          if (held && held.deviceId !== id) {
            const item = await get({
              pk: userPk(String(held.userId)),
              sk: devSk(String(held.deviceId)),
            });
            if (item) writes.deleteDevice(String(held.userId), String(held.deviceId), item);
            writes.touch(String(held.userId));
          }
        }
        if (mine) {
          // Tokens this device no longer carries stop belonging to it.
          for (const kind of ["expo", "voip"] as const) {
            const old = mine[`${kind}TokenDigest`];
            if (typeof old === "string" && old !== write[`${kind}TokenDigest`])
              writes.delete(deviceTokenKey(kind, old), {
                expression: "deviceId = :id",
                values: { ":id": id },
              });
          }
        }
        writes.put(
          { pk: userPk(userId), sk: devSk(id) },
          {
            id,
            sessionId,
            ciphertext: write.ciphertext,
            expoTokenDigest: write.expoTokenDigest,
            voipTokenDigest: write.voipTokenDigest,
          },
        );
        writes.put(
          deviceOwnerKey(id),
          { userId },
          owner
            ? { expression: "userId = :seen", values: { ":seen": String(owner.userId) } }
            : { expression: "attribute_not_exists(pk)" },
        );
        putDeviceTokens(writes, id, userId, write, observed);
        return (await writes.commit()) ? { done: true, value: undefined } : { done: false };
      });
    },

    amendDevice({ userId, id, amend }) {
      return serialized<void>(async () => {
        const version = await headVersion(userId);
        const item = await get({ pk: userPk(userId), sk: devSk(id) });
        if (!item) return { done: true, value: undefined };
        const change = await amend(String(item.ciphertext));
        if (change.kind === "keep") return { done: true, value: undefined };
        const writes = new Writes(userId, version);
        if (change.kind === "delete") writes.deleteDevice(userId, id, item);
        else {
          const { write } = change;
          for (const kind of ["expo", "voip"] as const) {
            const old = item[`${kind}TokenDigest`];
            if (typeof old === "string" && old !== write[`${kind}TokenDigest`])
              writes.delete(deviceTokenKey(kind, old), {
                expression: "deviceId = :id",
                values: { ":id": id },
              });
          }
          writes.put(
            { pk: userPk(userId), sk: devSk(id) },
            {
              id,
              sessionId: item.sessionId,
              ciphertext: write.ciphertext,
              expoTokenDigest: write.expoTokenDigest,
              voipTokenDigest: write.voipTokenDigest,
            },
          );
          const observed = new Map<string, Item | undefined>();
          for (const [kind, digest] of [
            ["expo", write.expoTokenDigest],
            ["voip", write.voipTokenDigest],
          ] as const)
            if (digest) observed.set(`${kind}:${digest}`, await get(deviceTokenKey(kind, digest)));
          putDeviceTokens(writes, id, userId, write, observed);
        }
        return (await writes.commit()) ? { done: true, value: undefined } : { done: false };
      });
    },

    endSession(userId, sessionId, nextSessionId) {
      if (nextSessionId === sessionId) return Promise.resolve();
      return serialized<void>(async () => {
        const version = await headVersion(userId);
        const [registrations, devices] = await Promise.all([
          children(userId, "Reg"),
          children(userId, "Dev"),
        ]);
        const regs = registrations.filter((row) => row.sessionId === sessionId).slice(0, CHUNK * 2);
        const devs = devices.filter((row) => row.sessionId === sessionId).slice(0, CHUNK);
        if (!regs.length && !devs.length) return { done: true, value: undefined };
        const retarget =
          nextSessionId !== undefined && (await isSessionLive(userId, nextSessionId));
        const writes = new Writes(userId, version);
        for (const row of regs) {
          if (retarget)
            writes.setSession(
              { pk: userPk(userId), sk: regSk(String(row.tokenDigest)) },
              nextSessionId,
            );
          else deleteRegistration(writes, userId, String(row.tokenDigest));
        }
        for (const row of devs) {
          if (retarget)
            writes.setSession({ pk: userPk(userId), sk: devSk(String(row.id)) }, nextSessionId);
          else writes.deleteDevice(userId, String(row.id), row);
        }
        if (!(await writes.commit())) return { done: false };
        // More of the session may remain beyond one transaction; the next pass reads again.
        return { done: false };
      });
    },
  };
}
