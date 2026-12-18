import { createHmac, timingSafeEqual } from "node:crypto";

/** What a signed ticket proves: the API checked this user's session and Space membership. */
export type SocketTicketClaims = { userId: string; spaceId: string };

const TICKET_TTL_SECONDS = 60;

const sign = (secret: string, body: string) =>
  createHmac("sha256", secret).update(body).digest("base64url");

/**
 * A short-lived ticket the browser gets from the API (which holds the session) and presents
 * when it opens the socket. The socket Lambda only verifies the signature, so `$connect`
 * needs neither Postgres nor the auth library.
 */
export function issueSocketTicket(
  secret: string,
  claims: SocketTicketClaims,
  now = Date.now(),
): string {
  const body = Buffer.from(
    JSON.stringify({ ...claims, exp: Math.floor(now / 1000) + TICKET_TTL_SECONDS }),
  ).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

export function verifySocketTicket(
  secret: string,
  ticket: string | undefined,
  now = Date.now(),
): SocketTicketClaims | null {
  if (!ticket || !secret) return null;
  const [body, signature, ...rest] = ticket.split(".");
  if (!body || !signature || rest.length > 0) return null;
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
    if (typeof claims.exp !== "number" || claims.exp * 1000 < now) return null;
    if (typeof claims.userId !== "string" || typeof claims.spaceId !== "string") return null;
    return { userId: claims.userId, spaceId: claims.spaceId };
  } catch {
    return null;
  }
}
