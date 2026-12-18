import { describe, expect, it } from "vitest";
import { createMemoryConnectionStore, createMemoryEventLog } from "./memory-stores.js";
import { createSocketRouter } from "./route-handler.js";
import type { ConnectionPusher, SocketServerMessage } from "./types.js";
import { WebSocketRealtimeFanout } from "./websocket-fanout.js";

function setup() {
  const connections = createMemoryConnectionStore();
  const events = createMemoryEventLog();
  const sent = new Map<string, SocketServerMessage[]>();
  const gone = new Set<string>();
  const pusher: ConnectionPusher = {
    async post(connectionId, data) {
      if (gone.has(connectionId)) return "gone";
      sent.set(connectionId, [...(sent.get(connectionId) ?? []), JSON.parse(data)]);
      return "ok";
    },
  };
  const router = createSocketRouter({
    connections,
    events,
    pusher,
    authenticate: async (event) => (event.headers?.cookie ? { userId: "u1" } : null),
    authorize: async (_user, topic) => topic.startsWith("thread:"),
  });
  const fanout = new WebSocketRealtimeFanout({ connections, events, pusher });
  const connect = (id: string) =>
    router({
      requestContext: { routeKey: "$connect", connectionId: id },
      headers: { cookie: "s" },
    });
  const frame = (id: string, body: unknown) =>
    router({
      requestContext: { routeKey: "$default", connectionId: id },
      body: JSON.stringify(body),
    });
  return { connections, sent, gone, router, fanout, connect, frame };
}

describe("websocket realtime fanout", () => {
  it("pushes a published signal to subscribed connections and local subscribers", async () => {
    const { fanout, connect, frame, sent } = setup();
    await connect("c1");
    await frame("c1", { action: "subscribe", topic: "thread:1" });
    const local: string[] = [];
    await fanout.subscribe("thread:1", (payload) => local.push(payload));
    await fanout.publish("thread:1", "hello");
    await fanout.publish("thread:2", "other");
    expect(local).toEqual(["hello"]);
    const events = sent.get("c1")?.filter((m) => m.type === "event");
    expect(events).toHaveLength(1);
    expect(events?.[0]).toMatchObject({ topic: "thread:1", payload: "hello" });
  });

  it("replays missed events on reconnect", async () => {
    const { fanout, connect, frame, sent } = setup();
    await connect("c1");
    await frame("c1", { action: "subscribe", topic: "thread:1" });
    await fanout.publish("thread:1", "one");
    const first = sent.get("c1")?.find((m) => m.type === "event");
    const lastId = first?.type === "event" ? first.id : undefined;
    await fanout.publish("thread:1", "two");
    await fanout.publish("thread:1", "three");
    await connect("c2");
    await frame("c2", { action: "subscribe", topic: "thread:1", since: lastId });
    const replayed = sent.get("c2")?.flatMap((m) => (m.type === "event" ? [m.payload] : []));
    expect(replayed).toEqual(["two", "three"]);
    expect(sent.get("c2")?.at(-1)).toMatchObject({ type: "subscribed" });
  });

  it("refuses unauthenticated sockets and forbidden topics", async () => {
    const { router, connect, frame, sent } = setup();
    expect(
      (await router({ requestContext: { routeKey: "$connect", connectionId: "x" } })).statusCode,
    ).toBe(401);
    await connect("c1");
    expect((await frame("c1", { action: "subscribe", topic: "admin:all" })).statusCode).toBe(403);
    expect(sent.get("c1")?.[0]).toMatchObject({ type: "error", reason: "forbidden" });
  });

  it("forgets a connection that is gone and after disconnect", async () => {
    const { fanout, connect, frame, gone, router, connections } = setup();
    await connect("c1");
    await frame("c1", { action: "subscribe", topic: "thread:1" });
    gone.add("c1");
    await fanout.publish("thread:1", "x");
    expect(await connections.connectionsFor("thread:1")).toEqual([]);
    await connect("c2");
    await frame("c2", { action: "subscribe", topic: "thread:1" });
    await router({ requestContext: { routeKey: "$disconnect", connectionId: "c2" } });
    expect(await connections.connectionsFor("thread:1")).toEqual([]);
  });

  it("relays to other processes without echoing locally twice", async () => {
    const connections = createMemoryConnectionStore();
    const events = createMemoryEventLog();
    const pusher: ConnectionPusher = { post: async () => "ok" };
    const listeners = new Set<(m: { origin: string; topic: string; payload: string }) => void>();
    const relay = {
      publish: async (m: { origin: string; topic: string; payload: string }) => {
        for (const l of listeners) l(m);
      },
      listen: async (l: (m: { origin: string; topic: string; payload: string }) => void) => {
        listeners.add(l);
        return async () => {
          listeners.delete(l);
        };
      },
    };
    const a = new WebSocketRealtimeFanout({ connections, events, pusher, relay });
    const b = new WebSocketRealtimeFanout({ connections, events, pusher, relay });
    const seenA: string[] = [];
    const seenB: string[] = [];
    await a.subscribe("t", (p) => seenA.push(p));
    await b.subscribe("t", (p) => seenB.push(p));
    await a.publish("t", "x");
    expect(seenA).toEqual(["x"]);
    expect(seenB).toEqual(["x"]);
  });
});
