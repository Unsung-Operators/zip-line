import { defineStore } from "../types.js";

/**
 * Who belongs to a Space and in which role (D4, epic #1). A membership is the pair
 * (space, user); the store only answers about the space it is asked about, so one organization
 * can never read another's members.
 */
type SpaceMembershipRef = { readonly spaceId: string; readonly userId: string };

export type SpaceMembership = {
  readonly userId: string;
  /** The stored role string ("owner", "member", or an organization-defined one). */
  readonly role: string;
};

export interface SpaceMembershipStore {
  /** The user's membership of the space, or undefined when they are not a member. */
  get(ref: SpaceMembershipRef): Promise<SpaceMembership | undefined>;
  /** Whether more than one person belongs to the space, so its chats and computers are shared. */
  isShared(spaceId: string): Promise<boolean>;
  /** Every member of the space, in no particular order. */
  list(spaceId: string): Promise<SpaceMembership[]>;
  /** The ids of every space the user belongs to, in no particular order. */
  spacesOf(userId: string): Promise<string[]>;
}

export const SPACE_MEMBERSHIP_STORE = defineStore<SpaceMembershipStore>("SpaceMembershipStore");
