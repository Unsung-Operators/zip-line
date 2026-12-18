import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Short-lived signed grants the API hands a signed-in browser, so the socket Lambda never needs
 * the session store or a database. A `connect` grant opens the socket for a user; a `topic`
 * grant lets that user subscribe to one topic the API already checked they may read.
 */
export type SocketGrant =
  | { kind: "connect"; userId: string }
  | { kind: "topic"; userId: string; topic: string };

type Signed = SocketGrant & { exp: number };

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const sign = (secret: string, body: string) =>
  createHmac("sha256", secret).update(`zipline-ws-grant.v1.${body}`).digest("base64url");

export function signSocketGrant(
  secret: string,
  grant: SocketGrant,
  ttlSeconds: number,
  nowMs: number = Date.now(),
): string {
  const signed: Signed = { ...grant, exp: Math.floor(nowMs / 1000) + ttlSeconds };
  const body = encode(JSON.stringify(signed));
  return `${body}.${sign(secret, body)}`;
}

/** The grant when the signature holds and it has not expired; otherwise null. */
export function verifySocketGrant(
  secret: string,
  token: string | undefined,
  nowMs: number = Date.now(),
): SocketGrant | null {
  if (!secret || !token) return null;
  const [body, signature, ...rest] = token.split(".");
  if (!body || !signature || rest.length > 0) return null;
  const expected = Buffer.from(sign(secret, body));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<Signed>;
    if (typeof value.exp !== "number" || value.exp * 1000 < nowMs) return null;
    if (typeof value.userId !== "string" || value.userId === "") return null;
    if (value.kind === "connect") return { kind: "connect", userId: value.userId };
    if (value.kind === "topic" && typeof value.topic === "string" && value.topic !== "") {
      return { kind: "topic", userId: value.userId, topic: value.topic };
    }
  } catch {
    // A body that is not JSON is not a grant.
  }
  return null;
}
