import type { ComputerRunStateSource } from "./computer-run-store.dynamodb.js";
import type { ComputerStore } from "./computer-store.js";

/** Lets the DynamoDB run ledger read computer state from the computer store. */
export function computerRunStateSource(computers: ComputerStore): ComputerRunStateSource {
  return {
    async get(computerId) {
      const computer = await computers.get(computerId);
      return computer && { state: computer.state, runningSince: computer.runningSince };
    },
    async listRunning() {
      return computers.listRunning();
    },
  };
}
