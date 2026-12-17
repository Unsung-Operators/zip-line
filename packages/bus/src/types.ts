/**
 * Pub/sub bus: code publishes to topics; consumers register named queues, optionally filtered by
 * message attributes (RabbitMQ-style routing). Drivers: `memory` (default, local dev and tests) and
 * `aws` (SNS topic -> SQS queue subscriptions).
 *
 * Handler contract (at-least-once delivery):
 * - A handler can run more than once for the same message. Every message carries an
 *   `idempotencyKey`; handlers must be safe to repeat for the same key.
 * - Resolve to acknowledge. Throw to reject: the message is redelivered up to `maxReceives` times,
 *   then moved to the queue's dead-letter queue.
 * - Ordering is only guaranteed per `groupId` on FIFO queues.
 */
export type BusAttributes = Record<string, string>;

/** SNS-style filter: every key must match, and a key matches when the attribute equals any listed value. */
export type BusFilter = Record<string, string[]>;

export type BusMessage<T = unknown> = {
  id: string;
  topic: string;
  payload: T;
  attributes: BusAttributes;
  idempotencyKey: string;
  groupId?: string;
  /** 1 on first delivery. */
  receiveCount: number;
};

export type BusHandler<T = unknown> = (message: BusMessage<T>) => Promise<void>;

export type PublishOptions = {
  /** Stable key for deduplication; generated when omitted. */
  idempotencyKey?: string;
  /** FIFO message group (thread id or run id) where ordering matters. */
  groupId?: string;
};

export type SubscribeOptions = {
  topic: string;
  filter?: BusFilter;
  /** FIFO queue: ordered per groupId, deduplicated by idempotencyKey. */
  fifo?: boolean;
  /** Deliveries before the message lands in the DLQ. Default 5. */
  maxReceives?: number;
};

export type Subscription = { stop(): Promise<void> };

export interface Bus {
  publish<T>(
    topic: string,
    payload: T,
    attributes?: BusAttributes,
    options?: PublishOptions,
  ): Promise<{ id: string }>;
  /** Register `queue` as a consumer. Registering the same queue name twice replaces the handler. */
  subscribe<T>(
    queue: string,
    options: SubscribeOptions,
    handler: BusHandler<T>,
  ): Promise<Subscription>;
  close(): Promise<void>;
}

export const DEFAULT_MAX_RECEIVES = 5;
