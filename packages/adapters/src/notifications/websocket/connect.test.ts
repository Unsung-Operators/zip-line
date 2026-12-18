import { describe, expect, it } from "vitest";
import { issueSocketTicket, verifySocketTicket } from "./connect-ticket.js";
import { createTopicAuthorizer, socketOwner } from "./topic-authorization.js";

const claims = { userId: "u1", spaceId: "s1" };

describe("socket tickets", () => {
  it("round-trips, and refuses tampering, a wrong secret and expiry", () => {
    const now = 1_000_000;
    const ticket = issueSocketTicket("secret", claims, now);
    expect(verifySocketTicket("secret", ticket, now + 1000)).toEqual(claims);
    expect(verifySocketTicket("other", ticket, now)).toBeNull();
    expect(verifySocketTicket("secret", `${ticket}x`, now)).toBeNull();
    const [body, signature] = ticket.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, userId: "u2", exp: 9e9 })).toString(
      "base64url",
    );
    expect(verifySocketTicket("secret", `${forged}.${signature}`, now)).toBeNull();
    expect(body).toBeTruthy();
    expect(verifySocketTicket("secret", ticket, now + 61_000)).toBeNull();
    expect(verifySocketTicket("secret", undefined, now)).toBeNull();
    expect(verifySocketTicket("", ticket, now)).toBeNull();
  });
});

describe("topic authorization", () => {
  const authorize = createTopicAuthorizer({
    async threads(spaceId, threadId) {
      if (spaceId !== "s1") return undefined;
      if (threadId === "shared") return {};
      if (threadId === "mine") return { memberUserId: "u1" };
      if (threadId === "theirs") return { memberUserId: "u2" };
      return undefined;
    },
  });
  const owner = socketOwner(claims);

  it("allows the user's own and Space topics", async () => {
    for (const topic of [
      "chat-alerts:u1",
      "organization-changes:u1",
      "roster-user:u1",
      "space-changes:s1",
      "roster-space:s1",
      "thread:shared",
      "thread:mine",
    ]) {
      expect(await authorize(owner, topic), topic).toBe(true);
    }
  });

  it("refuses other users, other Spaces, private chats, unknown and internal topics", async () => {
    for (const topic of [
      "chat-alerts:u2",
      "space-changes:s2",
      "thread:theirs",
      "thread:missing",
      "thread:",
      "run-ready",
      "secret-store-change",
      "computer-lease:c1",
    ]) {
      expect(await authorize(owner, topic), topic).toBe(false);
    }
    expect(await authorize("not-json", "chat-alerts:u1")).toBe(false);
  });

  it("refuses thread topics when no lookup is configured", async () => {
    expect(await createTopicAuthorizer()(owner, "thread:shared")).toBe(false);
  });
});
