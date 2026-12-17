import { afterAll } from "vitest";
import {
  asMember,
  closePostgresHandle,
  createPostgresThreadWorld,
  postgresHandle,
} from "../contract/postgres-thread-world.js";
import { describeThreadUnreadContract } from "../contract/thread-unread-contract.js";
import { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";
import { createPostgresThreadUnreadStore } from "./thread-unread-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);

afterAll(closePostgresHandle);

describeThreadUnreadContract(
  "postgres",
  async () => {
    const handle = postgresHandle(databaseUrl!);
    const world = await createPostgresThreadWorld(handle);
    return {
      world,
      storesFor: (userId) => ({
        unread: asMember(createPostgresThreadUnreadStore(handle.prisma), world.spaceId, userId),
        reads: asMember(createPostgresThreadReadStore(handle.prisma), world.spaceId, userId),
      }),
    };
  },
  enabled,
);
