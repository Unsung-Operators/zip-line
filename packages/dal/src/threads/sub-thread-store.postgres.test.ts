import { afterAll } from "vitest";
import {
  asMember,
  closePostgresHandle,
  createPostgresThreadWorld,
  postgresHandle,
} from "../contract/postgres-thread-world.js";
import { describeSubThreadContract } from "../contract/sub-thread-contract.js";
import { createPostgresSubThreadStore } from "./sub-thread-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);

afterAll(closePostgresHandle);

describeSubThreadContract(
  "postgres",
  async () => {
    const handle = postgresHandle(databaseUrl!);
    const world = await createPostgresThreadWorld(handle);
    return {
      world,
      storeFor: (userId) =>
        asMember(createPostgresSubThreadStore(handle.prisma), world.spaceId, userId),
    };
  },
  enabled,
);
