/** Wire messages the socket server pushes to a browser. */
export type SocketServerMessage =
  | { type: "event"; topic: string; id: string; payload: string }
  | { type: "subscribed"; topic: string; last: string | null }
  | { type: "error"; topic?: string; reason: string }
  | { type: "pong" };

/** Wire messages a browser sends. `since` is the last event id it saw for the topic; `grant` is the API's signed permission for it. */
export type SocketClientMessage =
  | { action: "subscribe"; topic: string; since?: string; grant?: string }
  | { action: "unsubscribe"; topic: string }
  | { action: "ping" };

export type LoggedEvent = { id: string; payload: string };

/** Which API Gateway connections listen to which topic. Never backed by Postgres. */
export interface ConnectionStore {
  setOwner(connectionId: string, userId: string): Promise<void>;
  ownerOf(connectionId: string): Promise<string | null>;
  add(connectionId: string, topic: string): Promise<void>;
  removeTopic(connectionId: string, topic: string): Promise<void>;
  /** Forget a connection and every topic it held. */
  removeConnection(connectionId: string): Promise<void>;
  connectionsFor(topic: string): Promise<string[]>;
}

/** Short-lived per-topic event log that lets a reconnecting client catch up. */
export interface EventLog {
  append(topic: string, payload: string): Promise<LoggedEvent>;
  /** Events after `afterId` (all retained events when omitted), oldest first. */
  since(topic: string, afterId: string | undefined, limit: number): Promise<LoggedEvent[]>;
}

type PushResult = "ok" | "gone";

/** Sends a frame to one connection (API Gateway PostToConnection). */
export interface ConnectionPusher {
  post(connectionId: string, data: string): Promise<PushResult>;
}
