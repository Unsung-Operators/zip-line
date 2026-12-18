import { describe, expect, it } from "vitest";
import type { PushRegistrationStore } from "../notifications/push-registration-store.js";
import { PushSessionEndedError } from "../notifications/push-registration-store.js";

type User = { userId: string; newSession: () => Promise<string> };

type Fixture = {
  store: PushRegistrationStore;
  /** An account with no registrations. Each call returns a different one. */
  newUser: () => Promise<User>;
  /** Ends the session, as sign-out or expiry does. */
  endSession: (user: User, sessionId: string) => Promise<void>;
  cleanup?: () => Promise<void>;
};

let counter = 0;
const digest = (label: string) => {
  counter += 1;
  return `digest-${label}-${Date.now()}-${counter}`;
};

/** The behaviour every `PushRegistrationStore` backend must have. */
export function describePushRegistrationContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`PushRegistrationStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const register = (
      f: Fixture,
      user: User,
      sessionId: string,
      tokenDigest: string,
      extra: { mode?: "register" | "import"; presentation?: "android_sender" } = {},
    ) =>
      f.store.register({
        userId: user.userId,
        tokenDigest,
        sessionId,
        ciphertext: `sealed-${tokenDigest}`,
        mode: extra.mode ?? "register",
        ...(extra.presentation ? { presentation: extra.presentation } : {}),
      });
    const digests = async (f: Fixture, user: User) =>
      (await f.store.list(user.userId)).map((row) => row.tokenDigest).sort();
    const device = (
      f: Fixture,
      user: User,
      id: string,
      sessionId: string,
      expo?: string,
      voip?: string,
    ) =>
      f.store.saveDevice({
        userId: user.userId,
        id,
        sessionId,
        ...(expo ? { incomingExpoTokenDigest: expo } : {}),
        ...(voip ? { incomingVoipTokenDigest: voip } : {}),
        prepare: async (previous) => ({
          ciphertext: `${previous ?? "new"}+`,
          expoTokenDigest: expo ?? null,
          voipTokenDigest: voip ?? null,
        }),
      });
    const deviceIds = async (f: Fixture, user: User) =>
      (await f.store.listDevices(user.userId)).map((row) => row.id).sort();

    it("lists nothing for an account with no registrations", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        expect(await f.store.list(user.userId)).toEqual([]);
        expect(await f.store.listDevices(user.userId)).toEqual([]);
      }));

    it("registers a token with its session and presentation", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const session = await user.newSession();
        const token = digest("a");
        expect(await register(f, user, session, token, { presentation: "android_sender" })).toBe(
          true,
        );
        expect(await f.store.list(user.userId)).toEqual([
          {
            tokenDigest: token,
            sessionId: session,
            ciphertext: `sealed-${token}`,
            presentation: "android_sender",
          },
        ]);
      }));

    it("replaces the session's previous token and keeps other sessions' tokens", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const [one, two] = [await user.newSession(), await user.newSession()];
        const [a, b, c] = [digest("a"), digest("b"), digest("c")];
        await register(f, user, one, a);
        await register(f, user, two, b);
        await register(f, user, one, c);
        expect(await digests(f, user)).toEqual([b, c].sort());
        await register(f, user, one, c);
        expect(await digests(f, user)).toEqual([b, c].sort());
      }));

    it("moves a token to the account that registers it last", () =>
      withFixture(async (f) => {
        const [first, second] = [await f.newUser(), await f.newUser()];
        const token = digest("shared");
        await register(f, first, await first.newSession(), token);
        await register(f, second, await second.newSession(), token);
        expect(await digests(f, first)).toEqual([]);
        expect(await digests(f, second)).toEqual([token]);
      }));

    it("lets exactly one account keep a token registered at the same moment", () =>
      withFixture(async (f) => {
        const [first, second] = [await f.newUser(), await f.newUser()];
        const [s1, s2] = [await first.newSession(), await second.newSession()];
        const token = digest("race");
        await Promise.all([register(f, first, s1, token), register(f, second, s2, token)]);
        const held = [...(await digests(f, first)), ...(await digests(f, second))];
        expect(held).toEqual([token]);
      }));

    it("imports only when neither the account nor the token is registered", () =>
      withFixture(async (f) => {
        const [first, second] = [await f.newUser(), await f.newUser()];
        const [s1, s2] = [await first.newSession(), await second.newSession()];
        const [a, b] = [digest("a"), digest("b")];
        expect(await register(f, first, s1, a, { mode: "import" })).toBe(true);
        expect(await register(f, first, s1, b, { mode: "import" })).toBe(false);
        expect(await register(f, second, s2, a, { mode: "import" })).toBe(false);
        expect(await digests(f, first)).toEqual([a]);
        expect(await digests(f, second)).toEqual([]);
      }));

    it("refuses a session that has ended and writes nothing", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const session = await user.newSession();
        await f.endSession(user, session);
        await expect(register(f, user, session, digest("a"))).rejects.toBeInstanceOf(
          PushSessionEndedError,
        );
        await expect(device(f, user, digest("dev"), session, digest("e"))).rejects.toBeInstanceOf(
          PushSessionEndedError,
        );
        expect(await f.store.list(user.userId)).toEqual([]);
        expect(await f.store.listDevices(user.userId)).toEqual([]);
      }));

    it("removes one token by digest, or all of an account's", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const other = await f.newUser();
        const [one, two] = [await user.newSession(), await user.newSession()];
        const [a, b, c] = [digest("a"), digest("b"), digest("c")];
        await register(f, user, one, a);
        await register(f, user, two, b);
        await register(f, other, await other.newSession(), c);
        await f.store.remove(user.userId, a);
        expect(await digests(f, user)).toEqual([b]);
        await f.store.remove(user.userId);
        expect(await digests(f, user)).toEqual([]);
        expect(await digests(f, other)).toEqual([c]);
        // The token is free to register again.
        await register(f, user, one, a);
        expect(await digests(f, user)).toEqual([a]);
      }));

    it("ends a session's registrations on sign-out, leaving other sessions", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const [one, two] = [await user.newSession(), await user.newSession()];
        const [a, b] = [digest("a"), digest("b")];
        await register(f, user, one, a);
        await register(f, user, two, b);
        await device(f, user, "device-one", one, digest("e1"));
        await device(f, user, "device-two", two, digest("e2"));
        await f.store.endSession(user.userId, one);
        expect(await digests(f, user)).toEqual([b]);
        expect(await deviceIds(f, user)).toEqual(["device-two"]);
      }));

    it("retargets a session's registrations to a live session, or removes them when it is not", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const [one, two, three] = [
          await user.newSession(),
          await user.newSession(),
          await user.newSession(),
        ];
        const [a, b] = [digest("a"), digest("b")];
        await register(f, user, one, a);
        await device(f, user, "device-one", one, digest("e1"));
        await f.store.endSession(user.userId, one, two);
        expect(await f.store.list(user.userId)).toMatchObject([{ tokenDigest: a, sessionId: two }]);
        expect(await f.store.listDevices(user.userId)).toMatchObject([
          { id: "device-one", sessionId: two },
        ]);
        await f.endSession(user, three);
        await register(f, user, two, b);
        await f.store.endSession(user.userId, two, three);
        expect(await f.store.list(user.userId)).toEqual([]);
        expect(await f.store.listDevices(user.userId)).toEqual([]);
      }));

    it("saves a device, passing the previous ciphertext on the next save", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        const session = await user.newSession();
        await device(f, user, "device-a", session, digest("e"));
        await device(f, user, "device-a", session, digest("e"));
        expect(await f.store.listDevices(user.userId)).toEqual([
          { id: "device-a", sessionId: session, ciphertext: "new++" },
        ]);
      }));

    it("gives a token to one device, taking it from the device that held it", () =>
      withFixture(async (f) => {
        const [first, second] = [await f.newUser(), await f.newUser()];
        const [s1, s2] = [await first.newSession(), await second.newSession()];
        const expo = digest("expo");
        const voip = digest("voip");
        await device(f, first, "device-a", s1, expo, voip);
        await device(f, second, "device-b", s2, expo);
        expect(await deviceIds(f, first)).toEqual([]);
        expect(await deviceIds(f, second)).toEqual(["device-b"]);
        // The voip token went with the first device, so another device can use it.
        await device(f, first, "device-c", s1, undefined, voip);
        expect(await deviceIds(f, first)).toEqual(["device-c"]);
      }));

    it("hands a device to the account that registers it next", () =>
      withFixture(async (f) => {
        const [first, second] = [await f.newUser(), await f.newUser()];
        const [s1, s2] = [await first.newSession(), await second.newSession()];
        await device(f, first, "device-a", s1, digest("e1"));
        await device(f, second, "device-a", s2, digest("e2"));
        expect(await deviceIds(f, first)).toEqual([]);
        expect(await f.store.listDevices(second.userId)).toEqual([
          { id: "device-a", sessionId: s2, ciphertext: "new+" },
        ]);
      }));

    it("amends a device: keep, replace, delete, and ignore another account's", () =>
      withFixture(async (f) => {
        const [user, other] = [await f.newUser(), await f.newUser()];
        const session = await user.newSession();
        const [expo, voip] = [digest("e"), digest("v")];
        await device(f, user, "device-a", session, expo, voip);
        await f.store.amendDevice({
          userId: user.userId,
          id: "device-a",
          amend: async () => ({ kind: "keep" }),
        });
        expect((await f.store.listDevices(user.userId))[0]?.ciphertext).toBe("new+");
        await f.store.amendDevice({
          userId: other.userId,
          id: "device-a",
          amend: async () => ({ kind: "delete" }),
        });
        expect(await deviceIds(f, user)).toEqual(["device-a"]);
        let seen: string | undefined;
        await f.store.amendDevice({
          userId: user.userId,
          id: "device-a",
          amend: async (current) => {
            seen = current;
            return {
              kind: "replace",
              write: { ciphertext: "voip-only", expoTokenDigest: null, voipTokenDigest: voip },
            };
          },
        });
        expect(seen).toBe("new+");
        expect(await f.store.listDevices(user.userId)).toEqual([
          { id: "device-a", sessionId: session, ciphertext: "voip-only" },
        ]);
        // The dropped expo token is free for another device.
        await device(f, user, "device-b", session, expo);
        expect(await deviceIds(f, user)).toEqual(["device-a", "device-b"]);
        await f.store.amendDevice({
          userId: user.userId,
          id: "device-a",
          amend: async () => ({ kind: "delete" }),
        });
        expect(await deviceIds(f, user)).toEqual(["device-b"]);
      }));
  });
}
