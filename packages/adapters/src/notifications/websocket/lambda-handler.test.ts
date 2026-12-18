import { describe, expect, it } from "vitest";
import { signSocketGrant, verifySocketGrant } from "./grant.js";
import { createSocketLambda } from "./lambda-handler.js";
import { createMemoryConnectionStore, createMemoryEventLog } from "./memory-stores.js";
import type { SocketServerMessage } from "./types.js";

const SECRET = "test-secret";

describe("socket grants", () => {
  it("round-trips, and rejects tampering, expiry and a wrong secret", () => {
    const token = signSocketGrant(SECRET, { kind: "connect", userId: "u1" }, 60, 1_000_000);
    expect(verifySocketGrant(SECRET, token, 1_000_000)).toEqual({ kind: "connect", userId: "u1" });
    expect(verifySocketGrant(SECRET, token, 1_000_000 + 61_000)).toBeNull();
    expect(verifySocketGrant("other", token, 1_000_000)).toBeNull();
    const [body, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ kind: "connect", userId: "u2", exp: 9e9 }),
    ).toString("base64url");
    expect(verifySocketGrant(SECRET, `${forged}.${sig}`, 1_000_000)).toBeNull();
    expect(verifySocketGrant(SECRET, `${body}.`, 1_000_000)).toBeNull();
    expect(verifySocketGrant(SECRET, undefined)).toBeNull();
  });
});

describe("socket Lambda", () => {
  function setup() {
    const sent: SocketServerMessage[] = [];
    const endpoints: string[] = [];
    const handler = createSocketLambda(
      async () => ({
        secret: SECRET,
        connections: createMemoryConnectionStore(),
        events: createMemoryEventLog(),
        pusherFor: async (endpoint) => {
          endpoints.push(endpoint);
          return {
            async post(_id, data) {
              sent.push(JSON.parse(data));
              return "ok";
            },
          };
        },
      }),
      {},
    );
    const ctx = (routeKey: string) => ({
      routeKey,
      connectionId: "c1",
      domainName: "abc.execute-api.us-east-1.amazonaws.com",
      stage: "nonprod",
    });
    const connect = (ticket?: string) =>
      handler({
        requestContext: ctx("$connect"),
        queryStringParameters: ticket ? { ticket } : null,
      });
    const frame = (body: unknown) =>
      handler({ requestContext: ctx("$default"), body: JSON.stringify(body) });
    return { sent, endpoints, connect, frame };
  }

  it("refuses a socket without a valid connect grant", async () => {
    const { connect } = setup();
    expect((await connect()).statusCode).toBe(401);
    expect((await connect("nope")).statusCode).toBe(401);
    const topicGrant = signSocketGrant(SECRET, { kind: "topic", userId: "u1", topic: "t" }, 60);
    expect((await connect(topicGrant)).statusCode).toBe(401);
  });

  it("subscribes only with a grant for that user and topic", async () => {
    const { connect, frame, sent, endpoints } = setup();
    const ticket = signSocketGrant(SECRET, { kind: "connect", userId: "u1" }, 60);
    expect((await connect(ticket)).statusCode).toBe(200);
    const subscribe = (topic: string, grant?: string) =>
      frame({ action: "subscribe", topic, ...(grant ? { grant } : {}) });
    expect((await subscribe("thread:1")).statusCode).toBe(403);
    const forOther = signSocketGrant(
      SECRET,
      { kind: "topic", userId: "u2", topic: "thread:1" },
      60,
    );
    expect((await subscribe("thread:1", forOther)).statusCode).toBe(403);
    const forTopic = signSocketGrant(
      SECRET,
      { kind: "topic", userId: "u1", topic: "thread:2" },
      60,
    );
    expect((await subscribe("thread:1", forTopic)).statusCode).toBe(403);
    const good = signSocketGrant(SECRET, { kind: "topic", userId: "u1", topic: "thread:1" }, 60);
    expect((await subscribe("thread:1", good)).statusCode).toBe(200);
    expect(sent.at(-1)).toMatchObject({ type: "subscribed", topic: "thread:1" });
    expect(endpoints[0]).toBe("https://abc.execute-api.us-east-1.amazonaws.com/nonprod");
  });
});
