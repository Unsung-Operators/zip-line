import type { HeldLock, Locks } from "../types.js";
import { LockHeldError, LockLostError } from "../types.js";
import type { DynamoHandle } from "./client.js";
import { SELF_SORT_KEY, systemKey } from "./keys.js";

/**
 * Locks as conditional writes on one item per key: `fence` counts holders and `expiresAt`
 * (epoch ms) is the lease end. Taking succeeds when the item is new or its lease has lapsed;
 * renewing and releasing require the holder's own fence, so a stale holder can never extend or
 * free a lease someone else now owns. The item expires from the table a day after it lapses.
 */
export function createDynamoLocks(handle: DynamoHandle, clock: () => number = Date.now): Locks {
  const key = (name: string) => ({ pk: systemKey("Lock", name), sk: SELF_SORT_KEY });

  async function update(
    name: string,
    expression: string,
    condition: string,
    values: Record<string, unknown>,
  ): Promise<number | undefined> {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      const result = await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: key(name),
          UpdateExpression: expression,
          ConditionExpression: condition,
          ExpressionAttributeNames: { "#e": "expiresAt", "#f": "fence", "#t": "ttl" },
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        }),
      );
      return Number(result.Attributes?.fence);
    } catch (error) {
      if ((error as { name?: string }).name === "ConditionalCheckFailedException") return undefined;
      throw error;
    }
  }

  const take = (name: string, ttlMs: number) => {
    const now = clock();
    return update(
      name,
      "ADD #f :one SET #e = :expires, #t = :ttl",
      "attribute_not_exists(#e) OR #e <= :now",
      {
        ":one": 1,
        ":now": now,
        ":expires": now + ttlMs,
        ":ttl": Math.ceil((now + ttlMs) / 1000) + 86_400,
      },
    );
  };
  const renew = (name: string, fence: number, ttlMs: number) => {
    const now = clock();
    return update(name, "SET #e = :expires, #t = :ttl", "#f = :fence AND #e > :now", {
      ":fence": fence,
      ":now": now,
      ":expires": now + ttlMs,
      ":ttl": Math.ceil((now + ttlMs) / 1000) + 86_400,
    });
  };
  const release = (name: string, fence: number) =>
    update(name, "SET #e = :zero, #t = :ttl", "#f = :fence", {
      ":fence": fence,
      ":zero": 0,
      ":ttl": Math.ceil(clock() / 1000) + 86_400,
    });

  return {
    async withLock<T>(
      name: string,
      options: { ttlMs: number; signal?: AbortSignal },
      work: (lock: HeldLock) => Promise<T>,
    ) {
      options.signal?.throwIfAborted();
      const fence = await take(name, options.ttlMs);
      if (fence === undefined) throw new LockHeldError(name);
      const lost = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
      const interval = setInterval(() => {
        renew(name, fence, options.ttlMs).then(
          (renewed) => {
            if (renewed === undefined) lost.abort(new LockLostError(name));
          },
          () => undefined, // A failed renewal is retried; the lease lapses on its own if they keep failing.
        );
      }, options.ttlMs / 5);
      try {
        const running = Promise.resolve().then(() => work({ key: name, fence, signal }));
        const lostFirst = new Promise<never>((_, reject) => {
          lost.signal.addEventListener("abort", () => reject(lost.signal.reason), { once: true });
        });
        lostFirst.catch(() => undefined);
        return await Promise.race([running, lostFirst]);
      } finally {
        clearInterval(interval);
        await release(name, fence).catch(() => undefined);
      }
    },
  };
}
