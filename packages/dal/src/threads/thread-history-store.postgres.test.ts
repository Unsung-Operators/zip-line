import { afterAll } from "vitest";
import {
  asMember,
  closePostgresHandle,
  createPostgresThreadWorld,
  postgresHandle,
} from "../contract/postgres-thread-world.js";
import { describeThreadHistoryContract } from "../contract/thread-history-contract.js";
import { createPostgresThreadHistoryStore } from "./thread-history-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);

afterAll(closePostgresHandle);

describeThreadHistoryContract(
  "postgres",
  async () => {
    const handle = postgresHandle(databaseUrl!);
    const world = await createPostgresThreadWorld(handle);
    const store = asMember(
      createPostgresThreadHistoryStore(handle.prisma),
      world.spaceId,
      world.ada,
    );
    return { world, store };
  },
  enabled,
);
