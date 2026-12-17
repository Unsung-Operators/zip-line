import { describe, expect, it, vi } from "vitest";
import { UnitOfWorkTooLargeError } from "../types.js";
import type { DynamoHandle } from "./client.js";
import { createDynamoUnitOfWork } from "./unit-of-work.js";

function handle() {
  const send = vi.fn(async () => ({}));
  return { send, handle: { table: "t", doc: { send } } as unknown as DynamoHandle };
}

describe("DynamoDB unit of work", () => {
  it("sends nothing when the work only reads", async () => {
    const { send, handle: h } = handle();
    await expect(createDynamoUnitOfWork(h).run(async () => "ok")).resolves.toBe("ok");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends the collected writes as one transaction", async () => {
    const { send, handle: h } = handle();
    await createDynamoUnitOfWork(h).run(async (tx) => {
      tx.put({ pk: "a", sk: "#" });
      tx.update({ pk: "b", sk: "#" }, { expression: "SET x = :x", values: { ":x": 1 } });
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the work throws", async () => {
    const { send, handle: h } = handle();
    await expect(
      createDynamoUnitOfWork(h).run(async (tx) => {
        tx.put({ pk: "a", sk: "#" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses more than 100 writes before sending any", async () => {
    const { send, handle: h } = handle();
    await expect(
      createDynamoUnitOfWork(h).run(async (tx) => {
        for (let i = 0; i < 101; i += 1) tx.put({ pk: `k${i}`, sk: "#" });
      }),
    ).rejects.toBeInstanceOf(UnitOfWorkTooLargeError);
    expect(send).not.toHaveBeenCalled();
  });
});
