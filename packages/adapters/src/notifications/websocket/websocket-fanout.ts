import { randomUUID } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { ConnectionPusher, ConnectionStore, EventLog, SocketServerMessage } from "./types.js";

const MAX_FRAME_BYTES = 100_000;

type Subscriber = (payload: string) => void;

/** Carries a signal to the other processes' in-process subscribers (the bus, #10). */
export interface FanoutRelay {
  publish(message: { origin: string; topic: string; payload: string }): Promise<void>;
  listen(
    onMessage: (message: { origin: string; topic: string; payload: string }) => void,
  ): Promise<() => Promise<void>>;
}

type WebSocketFanoutOptions = {
  connections: ConnectionStore;
  events: EventLog;
  pusher: ConnectionPusher;
  relay?: FanoutRelay;
  onError?: (message: string, error: unknown) => void;
};

export const encodeServerMessage = (message: SocketServerMessage) => JSON.stringify(message);

/**
 * Realtime fanout over API Gateway WebSockets. `publish` logs the signal (so a reconnecting
 * client can catch up), pushes it to every connection subscribed to the topic, and hands it to
 * in-process subscribers here and, through the relay, in other processes. It holds no
 * database connection of its own.
 */
export class WebSocketRealtimeFanout implements RealtimeFanout {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly origin = randomUUID();
  private stopRelay: (() => Promise<void>) | undefined;
  private relayStarting: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly options: WebSocketFanoutOptions) {}

  describe() {
    return {
      id: "websocket",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { distributed: true, push: true },
    };
  }

  async publish(topic: string, payload: string): Promise<void> {
    if (this.closed) return;
    if (Buffer.byteLength(payload, "utf8") > MAX_FRAME_BYTES) {
      throw new Error("Realtime signal exceeds the WebSocket frame limit");
    }
    const event = await this.options.events.append(topic, payload);
    this.deliver(topic, payload);
    await Promise.all([
      this.pushToConnections(topic, event.id, payload),
      this.options.relay
        ?.publish({ origin: this.origin, topic, payload })
        .catch((error) => this.options.onError?.("realtime relay publish failed", error)),
    ]);
  }

  async subscribe(topic: string, onMessage: Subscriber): Promise<() => Promise<void>> {
    if (this.closed) throw new Error("Realtime fanout is closed");
    const set = this.subscribers.get(topic) ?? new Set<Subscriber>();
    set.add(onMessage);
    this.subscribers.set(topic, set);
    await this.ensureRelay();
    let subscribed = true;
    return async () => {
      if (!subscribed) return;
      subscribed = false;
      const current = this.subscribers.get(topic);
      current?.delete(onMessage);
      if (current?.size === 0) this.subscribers.delete(topic);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.subscribers.clear();
    if (this.relayStarting) await this.relayStarting;
    if (this.stopRelay) await bestEffort("stop realtime relay", this.stopRelay());
  }

  private ensureRelay(): Promise<void> {
    const relay = this.options.relay;
    if (!relay) return Promise.resolve();
    this.relayStarting ??= relay
      .listen((message) => {
        if (message.origin !== this.origin) this.deliver(message.topic, message.payload);
      })
      .then((stop) => {
        this.stopRelay = stop;
      })
      .catch((error) => {
        this.relayStarting = undefined;
        this.options.onError?.("realtime relay listen failed", error);
      });
    return this.relayStarting;
  }

  private deliver(topic: string, payload: string): void {
    for (const subscriber of [...(this.subscribers.get(topic) ?? [])]) {
      try {
        subscriber(payload);
      } catch {
        // One broken local subscriber must not block the others.
      }
    }
  }

  private async pushToConnections(topic: string, id: string, payload: string): Promise<void> {
    const frame = encodeServerMessage({ type: "event", topic, id, payload });
    let targets: string[];
    try {
      targets = await this.options.connections.connectionsFor(topic);
    } catch (error) {
      this.options.onError?.("realtime connection lookup failed", error);
      return;
    }
    await Promise.all(
      targets.map(async (connectionId) => {
        try {
          const result = await this.options.pusher.post(connectionId, frame);
          if (result === "gone") await this.options.connections.removeConnection(connectionId);
        } catch (error) {
          // The client catches up from the event log when it reconnects.
          this.options.onError?.("realtime push failed", error);
        }
      }),
    );
  }
}
