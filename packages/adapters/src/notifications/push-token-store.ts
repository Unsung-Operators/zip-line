import type { PushRegistrationStore } from "@rakazo/dal";
import { createPostgresPushRegistrationStore, PushSessionEndedError } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { credentialDigest } from "../secrets/credential-digest.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";

export interface PushRecord {
  token: string;
  sessionId?: string;
  presentation?: "android_sender";
}

export type CallPushRegistration = {
  deviceId: string;
  platform: "ios" | "android";
  expoToken?: string;
  voipToken?: string;
};
export type CallPushDevice = CallPushRegistration & {
  userId: string;
  sessionId: string;
  revision: string;
};

/** Per-device registrations, shared by API replicas and notification workers. */
export interface PushTokenStore {
  saveDevice?(userId: string, registration: CallPushRegistration, sessionId: string): Promise<void>;
  devices?(userId: string): Promise<CallPushDevice[]>;
  removeDevice?(
    userId: string,
    deviceId: string,
    revision: string,
    transport?: "voip" | "expo",
  ): Promise<void>;
  list(userId: string): Promise<PushRecord[]>;
  save(
    userId: string,
    token: string,
    sessionId: string,
    presentation?: "android_sender",
  ): Promise<void>;
  /** Import only when neither the account nor the device is registered already. */
  importLegacy(userId: string, token: string, sessionId: string): Promise<boolean>;
  remove(userId: string, tokenDigest?: string): Promise<void>;
  endSession(userId: string, sessionId: string, nextSessionId?: string): Promise<void>;
}

export { PushSessionEndedError };

const sealContext = (operationId: string, userId: string) => ({
  operationId,
  traceId: operationId,
  spaceId: "",
  userId,
  signal: new AbortController().signal,
});

/** Seals and opens the tokens; where they are kept is the `PushRegistrationStore`'s business. */
export class PrismaPushTokenStore implements PushTokenStore {
  private readonly encryption: EncryptedSecretStore;
  private readonly registrations: PushRegistrationStore;

  constructor(
    prisma: PrismaClient,
    encryptionKey: string,
    registrations: PushRegistrationStore = createPostgresPushRegistrationStore(prisma),
  ) {
    this.encryption = new EncryptedSecretStore(encryptionKey);
    this.registrations = registrations;
  }

  async saveDevice(
    userId: string,
    registration: CallPushRegistration,
    sessionId: string,
  ): Promise<void> {
    const id = credentialDigest(registration.deviceId);
    await this.registrations.saveDevice({
      userId,
      id,
      sessionId,
      ...(registration.expoToken
        ? { incomingExpoTokenDigest: credentialDigest(registration.expoToken) }
        : {}),
      ...(registration.voipToken
        ? { incomingVoipTokenDigest: credentialDigest(registration.voipToken) }
        : {}),
      prepare: async (previousCiphertext) => {
        const previous = previousCiphertext
          ? (JSON.parse(
              await this.encryption.load(previousCiphertext, `call-push:${id}`),
            ) as CallPushRegistration)
          : undefined;
        const merged = { ...previous, ...registration };
        const sealed = await this.encryption.put(
          JSON.stringify(merged),
          sealContext("push.register", userId),
          {
            recordId: `call-push:${id}`,
          },
        );
        return {
          ciphertext: sealed.ciphertext,
          expoTokenDigest: merged.expoToken ? credentialDigest(merged.expoToken) : null,
          voipTokenDigest: merged.voipToken ? credentialDigest(merged.voipToken) : null,
        };
      },
    });
  }

  async devices(userId: string): Promise<CallPushDevice[]> {
    const rows = await this.registrations.listDevices(userId);
    return Promise.all(
      rows.map(async (row) => ({
        ...(JSON.parse(
          await this.encryption.load(row.ciphertext, `call-push:${row.id}`),
        ) as CallPushRegistration),
        userId,
        sessionId: row.sessionId,
        revision: row.ciphertext,
      })),
    );
  }

  async removeDevice(
    userId: string,
    deviceId: string,
    revision: string,
    transport?: "voip" | "expo",
  ): Promise<void> {
    const id = credentialDigest(deviceId);
    const failed = JSON.parse(
      await this.encryption.load(revision, `call-push:${id}`),
    ) as CallPushRegistration;
    await this.registrations.amendDevice({
      userId,
      id,
      amend: async (currentCiphertext) => {
        const registration =
          currentCiphertext === revision
            ? { ...failed }
            : (JSON.parse(
                await this.encryption.load(currentCiphertext, `call-push:${id}`),
              ) as CallPushRegistration);
        // Only the token that actually failed goes; a newer one registered meanwhile stays.
        if (transport !== "expo" && registration.voipToken === failed.voipToken)
          delete registration.voipToken;
        if (transport !== "voip" && registration.expoToken === failed.expoToken)
          delete registration.expoToken;
        if (!registration.voipToken && !registration.expoToken) return { kind: "delete" };
        const sealed = await this.encryption.put(
          JSON.stringify(registration),
          sealContext("push.invalidate", userId),
          { recordId: `call-push:${id}` },
        );
        return {
          kind: "replace",
          write: {
            ciphertext: sealed.ciphertext,
            voipTokenDigest: registration.voipToken
              ? credentialDigest(registration.voipToken)
              : null,
            expoTokenDigest: registration.expoToken
              ? credentialDigest(registration.expoToken)
              : null,
          },
        };
      },
    });
  }

  async list(userId: string): Promise<PushRecord[]> {
    const rows = await this.registrations.list(userId);
    return Promise.all(
      rows.map(async (row) => ({
        token: await this.encryption.load(row.ciphertext, `push-token:${userId}`),
        sessionId: row.sessionId,
        ...(row.presentation === "android_sender"
          ? { presentation: "android_sender" as const }
          : {}),
      })),
    );
  }

  async save(
    userId: string,
    token: string,
    sessionId: string,
    presentation?: "android_sender",
  ): Promise<void> {
    await this.register(userId, token, sessionId, "register", presentation);
  }

  importLegacy(userId: string, token: string, sessionId: string): Promise<boolean> {
    return this.register(userId, token, sessionId, "import");
  }

  private async register(
    userId: string,
    token: string,
    sessionId: string,
    mode: "register" | "import",
    presentation?: "android_sender",
  ): Promise<boolean> {
    const value = token.trim();
    if (!value) throw new Error("Push token is empty");
    const sealed = await this.encryption.put(value, sealContext("push.register", userId), {
      recordId: `push-token:${userId}`,
    });
    return this.registrations.register({
      userId,
      tokenDigest: credentialDigest(value),
      sessionId,
      ciphertext: sealed.ciphertext,
      ...(presentation ? { presentation } : {}),
      mode,
    });
  }

  remove(userId: string, tokenDigest?: string): Promise<void> {
    return this.registrations.remove(userId, tokenDigest);
  }

  endSession(userId: string, sessionId: string, nextSessionId?: string): Promise<void> {
    return this.registrations.endSession(userId, sessionId, nextSessionId);
  }
}
