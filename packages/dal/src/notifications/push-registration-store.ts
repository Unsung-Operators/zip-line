import { defineStore } from "../types.js";

/** A signed-in session ended (or never existed), so it can no longer publish a push token. */
export class PushSessionEndedError extends Error {
  constructor() {
    super("Push session ended");
  }
}

/**
 * One account's notification token, sealed by the caller: `ciphertext` is opaque to the store and
 * `tokenDigest` is the token's stable digest (the store never sees the token itself).
 */
export type PushRegistrationRecord = {
  readonly tokenDigest: string;
  readonly sessionId: string;
  readonly ciphertext: string;
  /** "android_sender" when the installed Android build renders data-only sender pushes. */
  readonly presentation: "android_sender" | null;
};

/** One physical device that can ring for calls (an Expo token, a VoIP token, or both). */
type CallPushDeviceRecord = {
  /** Digest of the device id, so the id itself is not stored. */
  readonly id: string;
  readonly sessionId: string;
  readonly ciphertext: string;
};

/** What a device row holds once sealed: the digests make each physical token have one owner. */
export type CallPushDeviceWrite = {
  readonly ciphertext: string;
  readonly expoTokenDigest: string | null;
  readonly voipTokenDigest: string | null;
};

type CallPushDeviceAmendment =
  | { readonly kind: "keep" }
  | { readonly kind: "delete" }
  | { readonly kind: "replace"; readonly write: CallPushDeviceWrite };

/**
 * Notification registrations for the account's devices (D9, epic #1): the per-session push token
 * list and the per-device call push tokens. Every write is serialized per account, so a sign-out
 * and a registration never interleave. Cross-account rule: one physical token has one owner, and
 * registering it again moves it to the new account.
 */
export interface PushRegistrationStore {
  list(userId: string): Promise<PushRegistrationRecord[]>;
  /**
   * Stores the token for the session. `register` replaces the session's previous token and takes
   * the token from any other account; `import` writes only when neither the account nor the token
   * is registered already and returns false otherwise. Throws `PushSessionEndedError` when the
   * session is not live. Returns true when written.
   */
  register(input: {
    userId: string;
    tokenDigest: string;
    sessionId: string;
    ciphertext: string;
    presentation?: "android_sender";
    mode: "register" | "import";
  }): Promise<boolean>;
  /** Removes the account's registrations, or only the one with this digest. */
  remove(userId: string, tokenDigest?: string): Promise<void>;
  listDevices(userId: string): Promise<CallPushDeviceRecord[]>;
  /**
   * Registers or updates a device. `prepare` receives the account's current ciphertext for the
   * device (if any), runs while the account is serialized, and returns what to store; it may run
   * more than once. A token held by another device is taken from it. Throws
   * `PushSessionEndedError` when the session is not live.
   */
  saveDevice(input: {
    userId: string;
    id: string;
    sessionId: string;
    /** Digests of the incoming tokens, so the backend can serialize on them. */
    incomingExpoTokenDigest?: string;
    incomingVoipTokenDigest?: string;
    prepare: (previousCiphertext: string | undefined) => Promise<CallPushDeviceWrite>;
  }): Promise<void>;
  /** Applies a change to one of the account's devices; does nothing when it is not theirs. */
  amendDevice(input: {
    userId: string;
    id: string;
    amend: (currentCiphertext: string) => Promise<CallPushDeviceAmendment>;
  }): Promise<void>;
  /**
   * Ends a session's registrations (both token kinds): sign-out removes them. With
   * `nextSessionId` they move to that session instead, unless it is not live, which removes them.
   */
  endSession(userId: string, sessionId: string, nextSessionId?: string): Promise<void>;
}

export const PUSH_REGISTRATION_STORE = defineStore<PushRegistrationStore>("PushRegistrationStore");
