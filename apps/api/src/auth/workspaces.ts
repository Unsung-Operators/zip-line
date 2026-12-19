import { randomBytes } from "node:crypto";
import type { Dal } from "@rakazo/dal";
import { SPACE_DIRECTORY_STORE } from "@rakazo/dal";
import { personalOrganizationSlug } from "@rakazo/db";
import { authDatabase } from "./auth-database.js";

type Env = Record<string, string | undefined>;

/**
 * Where spaces and memberships live. `SPACE_DIRECTORY_MODE=dal` with `DB_BACKEND=dynamodb` keeps
 * them in the DynamoDB table; unset or `legacy` keeps them on PostgreSQL, where nothing changes.
 */
export function spaceDirectory(dal: Dal, env: Env = process.env) {
  return env.SPACE_DIRECTORY_MODE === "dal" && dal.backend === "dynamodb"
    ? dal.store(SPACE_DIRECTORY_STORE)
    : undefined;
}

/** What the sign-in library needs: its database and, on DynamoDB, where workspaces live. */
export function authStores(dal: Dal, env: Env = process.env) {
  const directory = spaceDirectory(dal, env);
  return {
    database: authDatabase(dal, env),
    workspaces: directory && {
      hasWorkspace: (userId: string) => directory.hasMembership(userId),
      provision: async (user: { id: string }) => {
        await directory.provisionPersonal({
          userId: user.id,
          spaceId: randomBytes(16).toString("hex"),
          name: "Personal",
          slug: personalOrganizationSlug(user.id),
        });
      },
    },
  };
}
