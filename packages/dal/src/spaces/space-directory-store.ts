import { defineStore } from "../types.js";

/** The Space a request acts in, and whether an operator has paused it. */
export type OpenedSpace = { readonly spaceId: string; readonly paused: boolean };

/** What the picker knows about a Space a user belongs to. */
export type SpaceCandidate = {
  readonly spaceId: string;
  readonly paused: boolean;
  readonly isDefault: boolean;
  readonly createdAt: number;
};

/**
 * Which Space a user opens when no Space is named: an unpaused one before a paused one, then the
 * organization's default Space, then the oldest, then the lowest id. Undefined when there is none.
 */
export function pickOpenedSpace(candidates: readonly SpaceCandidate[]): OpenedSpace | undefined {
  const [first] = [...candidates].sort(
    (a, b) =>
      Number(a.paused) - Number(b.paused) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      a.createdAt - b.createdAt ||
      (a.spaceId < b.spaceId ? -1 : a.spaceId > b.spaceId ? 1 : 0),
  );
  return first && { spaceId: first.spaceId, paused: first.paused };
}

/**
 * Spaces as the sign-in path and every request see them (D4 part 2): whether a user has a
 * workspace, which one a request opens, and creating a person's first one. Members, invitations
 * and organization settings are other stores.
 */
export interface SpaceDirectoryStore {
  /** Whether the user belongs to any Space. */
  hasMembership(userId: string): Promise<boolean>;
  /**
   * The Space a request acts in. With `spaceId` it is that Space, or undefined when the user is not
   * a member. Without, the user's best Space (see `pickOpenedSpace`), within `organizationId` when
   * given; Spaces being deleted are never opened.
   */
  open(input: {
    userId: string;
    spaceId?: string | null;
    organizationId?: string | null;
  }): Promise<OpenedSpace | undefined>;
  /**
   * A personal organization owned by the user, with a default Space of the same id. Safe to repeat
   * and to run concurrently: a taken `slug` joins the organization that holds it. Returns the Space id.
   */
  provisionPersonal(input: {
    userId: string;
    spaceId: string;
    name: string;
    slug: string;
  }): Promise<{ spaceId: string }>;
}

export const SPACE_DIRECTORY_STORE = defineStore<SpaceDirectoryStore>("SpaceDirectoryStore");
