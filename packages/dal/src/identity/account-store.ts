import { defineStore } from "../types.js";

/**
 * A sign-in method linked to a user (the auth library's `account` row): a password, or an OAuth
 * provider's tokens. Values are opaque strings; sealing them is the caller's business.
 */
export type AccountRecord = {
  readonly id: string;
  readonly userId: string;
  /** The provider's id for the user (the user's own id for the password provider). */
  readonly accountId: string;
  readonly providerId: string;
  readonly accessToken: string | null;
  readonly refreshToken: string | null;
  readonly idToken: string | null;
  readonly accessTokenExpiresAt: Date | null;
  readonly refreshTokenExpiresAt: Date | null;
  readonly scope: string | null;
  readonly password: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type AccountCreate = Pick<AccountRecord, "userId" | "accountId" | "providerId"> &
  Partial<
    Omit<AccountRecord, "id" | "userId" | "accountId" | "providerId" | "createdAt" | "updatedAt">
  > & { readonly id?: string };

/** The fields `update` can change; the user and the provider identity stay as created. */
export type AccountChanges = Partial<
  Omit<AccountRecord, "id" | "userId" | "accountId" | "providerId" | "createdAt" | "updatedAt">
>;

export interface AccountStore {
  create(input: AccountCreate): Promise<AccountRecord>;
  /** The user's linked account, or null when it is missing or another user's. */
  get(input: { userId: string; id: string }): Promise<AccountRecord | null>;
  /** Every account the user has linked, ordered by id. */
  listForUser(input: { userId: string }): Promise<AccountRecord[]>;
  /** Applies the changes and refreshes `updatedAt`; null when missing or another user's. */
  update(input: {
    userId: string;
    id: string;
    changes: AccountChanges;
  }): Promise<AccountRecord | null>;
  /** Unlinks the account; false when it was missing or another user's. */
  remove(input: { userId: string; id: string }): Promise<boolean>;
}

export const ACCOUNT_STORE = defineStore<AccountStore>("AccountStore");
