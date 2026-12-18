import { randomUUID } from "node:crypto";
import { describeComputerRunContract } from "../contract/computer-run-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoComputerRunStore } from "./computer-run-store.dynamodb.js";
import type { ComputerRunSubject } from "./computer-run-store.js";

describeComputerRunContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const computers = new Map<
      string,
      { subject: ComputerRunSubject; state: string; runningSince: Date | null }
    >();
    const store = createDynamoComputerRunStore(handle, {
      get: async (id) => computers.get(id),
      listRunning: async () =>
        [...computers.values()]
          .filter((c) => (c.state === "running" || c.state === "suspending") && c.runningSince)
          .map((c) => ({ ...c.subject, runningSince: c.runningSince as Date })),
    });
    return {
      store,
      newComputer: async (overrides) => {
        const subject = {
          id: `computer${randomUUID().replaceAll("-", "")}`,
          spaceId: "space",
          userId: "user",
          kind: "fake",
          providerRef: "ref",
          ...overrides,
        };
        computers.set(subject.id, { subject, state: "stopped", runningSince: null });
        return subject;
      },
      setComputer: async (id, state) => {
        const current = computers.get(id);
        if (state === "deleted" || !current) computers.delete(id);
        else computers.set(id, { ...current, ...state });
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
