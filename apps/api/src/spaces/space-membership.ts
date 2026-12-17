import { ClientError } from "@rakazo/core";
import type { Dal, SpaceMembershipStore } from "@rakazo/dal";
import { createPostgresSpaceMembershipStore, SPACE_MEMBERSHIP_STORE } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/** The membership store for the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function spaceMemberships(deps: { prisma: PrismaClient; dal?: Dal }): SpaceMembershipStore {
  return deps.dal
    ? deps.dal.store(SPACE_MEMBERSHIP_STORE)
    : createPostgresSpaceMembershipStore(deps.prisma);
}

/** Throws FORBIDDEN unless the user belongs to the space. */
export async function requireSpaceMember(
  memberships: SpaceMembershipStore,
  ref: { spaceId: string; userId: string },
): Promise<void> {
  if (!(await memberships.get(ref)))
    throw new ClientError("FORBIDDEN", "Not a member of this Space");
}
