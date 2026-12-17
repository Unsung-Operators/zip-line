import { randomUUID } from "node:crypto";
import { matchesFilter } from "./filter.js";
import type {
  Bus,
  BusAttributes,
  BusHandler,
  BusMessage,
  PublishOptions,
  SubscribeOptions,
} from "./types.js";
import { DEFAULT_MAX_RECEIVES } from "./types.js";

type QueueState = {
  name: string;
  options: SubscribeOptions;
  handler: BusHandler;
  pending: BusMessage[];
  seen: Set<string>;
  dead: BusMessage[];
  draining: Promise<void> | null;
};

/** In-process bus for local development and tests. */
export type MemoryBus = Bus & {
  /** Resolves when every queue is empty and no handler is running. */
  idle(): Promise<void>;
  deadLetters(queue: string): BusMessage[];
};

export function createMemoryBus(): MemoryBus {
  const queues = new Map<string, QueueState>();

  async function drain(queue: QueueState): Promise<void> {
    while (queue.pending.length > 0) {
      const message = queue.pending.shift() as BusMessage;
      try {
        await queue.handler(message);
      } catch {
        const max = queue.options.maxReceives ?? DEFAULT_MAX_RECEIVES;
        if (message.receiveCount >= max) queue.dead.push(message);
        else queue.pending.push({ ...message, receiveCount: message.receiveCount + 1 });
      }
    }
  }

  function kick(queue: QueueState): void {
    if (queue.draining) return;
    queue.draining = Promise.resolve()
      .then(() => drain(queue))
      .finally(() => {
        queue.draining = null;
        if (queue.pending.length > 0) kick(queue);
      });
  }

  return {
    async publish<T>(
      topic: string,
      payload: T,
      attributes: BusAttributes = {},
      options: PublishOptions = {},
    ) {
      const id = randomUUID();
      const message: BusMessage = {
        id,
        topic,
        payload,
        attributes,
        idempotencyKey: options.idempotencyKey ?? id,
        groupId: options.groupId,
        receiveCount: 1,
      };
      for (const queue of queues.values()) {
        if (queue.options.topic !== topic || !matchesFilter(queue.options.filter, attributes))
          continue;
        if (queue.options.fifo) {
          if (queue.seen.has(message.idempotencyKey)) continue;
          queue.seen.add(message.idempotencyKey);
        }
        queue.pending.push({ ...message });
        kick(queue);
      }
      return { id };
    },
    async subscribe<T>(name: string, options: SubscribeOptions, handler: BusHandler<T>) {
      const existing = queues.get(name);
      const queue: QueueState = existing ?? {
        name,
        options,
        handler: handler as BusHandler,
        pending: [],
        seen: new Set(),
        dead: [],
        draining: null,
      };
      queue.options = options;
      queue.handler = handler as BusHandler;
      queues.set(name, queue);
      return {
        async stop() {
          if (queues.get(name) === queue) queues.delete(name);
        },
      };
    },
    async idle() {
      for (;;) {
        const running = [...queues.values()].map((queue) => queue.draining).filter(Boolean);
        if (running.length === 0) return;
        await Promise.all(running);
      }
    },
    deadLetters(queue) {
      return queues.get(queue)?.dead ?? [];
    },
    async close() {
      queues.clear();
    },
  };
}
