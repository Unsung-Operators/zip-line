import { newEventId } from "./event-id.js";
import type { ConnectionStore, EventLog, LoggedEvent } from "./types.js";

export function createMemoryConnectionStore(): ConnectionStore {
  const byTopic = new Map<string, Set<string>>();
  const owners = new Map<string, string>();
  return {
    async setOwner(connectionId, userId) {
      owners.set(connectionId, userId);
    },
    async ownerOf(connectionId) {
      return owners.get(connectionId) ?? null;
    },
    async add(connectionId, topic) {
      const set = byTopic.get(topic) ?? new Set<string>();
      set.add(connectionId);
      byTopic.set(topic, set);
    },
    async removeTopic(connectionId, topic) {
      byTopic.get(topic)?.delete(connectionId);
    },
    async removeConnection(connectionId) {
      owners.delete(connectionId);
      for (const set of byTopic.values()) set.delete(connectionId);
    },
    async connectionsFor(topic) {
      return [...(byTopic.get(topic) ?? [])];
    },
  };
}

export function createMemoryEventLog(retain = 200): EventLog {
  const byTopic = new Map<string, LoggedEvent[]>();
  return {
    async append(topic, payload) {
      const event = { id: newEventId(), payload };
      const events = byTopic.get(topic) ?? [];
      events.push(event);
      if (events.length > retain) events.splice(0, events.length - retain);
      byTopic.set(topic, events);
      return event;
    },
    async since(topic, afterId, limit) {
      const events = byTopic.get(topic) ?? [];
      return events.filter((event) => afterId === undefined || event.id > afterId).slice(0, limit);
    },
  };
}
