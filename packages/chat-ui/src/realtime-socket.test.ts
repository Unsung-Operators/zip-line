import { describe, expect, it } from "vitest";
import type { SocketLike } from "./realtime-socket.js";
import { createRealtimeSocket } from "./realtime-socket.js";

class FakeSocket implements SocketLike {
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  event(topic: string, id: string, payload: string) {
    this.onmessage?.({ data: JSON.stringify({ type: "event", topic, id, payload }) });
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const timers: (() => void)[] = [];
  const client = createRealtimeSocket({
    open: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimer: (run) => {
      timers.push(run);
      return () => {};
    },
  });
  return { sockets, timers, client };
}

describe("realtime socket client", () => {
  it("delivers events and drops ones it has already seen", () => {
    const { sockets, client } = setup();
    const seen: string[] = [];
    client.subscribe("thread:1", (payload) => seen.push(payload));
    sockets[0]?.onopen?.();
    sockets[0]?.event("thread:1", "a", "one");
    sockets[0]?.event("thread:1", "a", "one");
    sockets[0]?.event("thread:1", "b", "two");
    expect(seen).toEqual(["one", "two"]);
  });

  it("reconnects and resubscribes from the last event id", () => {
    const { sockets, timers, client } = setup();
    const seen: string[] = [];
    client.subscribe("thread:1", (payload) => seen.push(payload));
    sockets[0]?.onopen?.();
    sockets[0]?.event("thread:1", "a", "one");
    sockets[0]?.onclose?.();
    timers[0]?.();
    sockets[1]?.onopen?.();
    expect(JSON.parse(sockets[1]?.sent[0] ?? "{}")).toEqual({
      action: "subscribe",
      topic: "thread:1",
      since: "a",
    });
    sockets[1]?.event("thread:1", "b", "two");
    expect(seen).toEqual(["one", "two"]);
  });

  it("unsubscribes when the last listener leaves", () => {
    const { sockets, client } = setup();
    const stop = client.subscribe("t", () => {});
    sockets[0]?.onopen?.();
    stop();
    expect(JSON.parse(sockets[0]?.sent.at(-1) ?? "{}")).toEqual({
      action: "unsubscribe",
      topic: "t",
    });
  });
});

describe("realtime socket client with grants", () => {
  it("opens asynchronously and sends each topic's grant with its subscribe", async () => {
    const sockets: FakeSocket[] = [];
    const client = createRealtimeSocket({
      open: async () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      grantFor: async (topic) => `grant-${topic}`,
      setTimer: () => () => {},
    });
    client.subscribe("thread:1", () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    sockets[0]?.onopen?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(sockets[0]?.sent[0] ?? "{}")).toEqual({
      action: "subscribe",
      topic: "thread:1",
      grant: "grant-thread:1",
    });
  });

  it("retries later when opening fails", async () => {
    const timers: (() => void)[] = [];
    const client = createRealtimeSocket({
      open: async () => {
        throw new Error("ticket refused");
      },
      setTimer: (run) => {
        timers.push(run);
        return () => {};
      },
    });
    client.subscribe("thread:1", () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(timers).toHaveLength(1);
  });
});
