/** The browser WebSocket surface the client uses; tests pass a fake. */
export type SocketLike = {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
};

type RealtimeSocketOptions = {
  /** May be async: the app fetches a fresh sign-in ticket from the API for every connection. */
  open(): SocketLike | Promise<SocketLike>;
  setTimer?(run: () => void, ms: number): () => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
};

type Listener = (payload: string) => void;

const defaultTimer = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

/**
 * Keeps one socket open for the topics a screen listens to. After a drop it reconnects with
 * backoff and re-subscribes each topic with the id of the last event it saw, so the server
 * replays what was missed. Events already seen are dropped by id.
 */
export function createRealtimeSocket(options: RealtimeSocketOptions) {
  const setTimer = options.setTimer ?? defaultTimer;
  const base = options.baseDelayMs ?? 500;
  const max = options.maxDelayMs ?? 15_000;
  const topics = new Map<string, { listeners: Set<Listener>; last?: string }>();
  let socket: SocketLike | undefined;
  let ready = false;
  let attempt = 0;
  let cancelTimer: (() => void) | undefined;
  let stopped = false;
  let opening = false;

  const sendSubscribe = (topic: string) => {
    const since = topics.get(topic)?.last;
    socket?.send(JSON.stringify({ action: "subscribe", topic, ...(since ? { since } : {}) }));
  };

  const scheduleReconnect = () => {
    const delay = Math.min(max, base * 2 ** attempt);
    attempt += 1;
    cancelTimer = setTimer(connect, delay);
  };

  function connect() {
    if (stopped || socket || opening) return;
    let pending: SocketLike | Promise<SocketLike>;
    try {
      pending = options.open();
    } catch {
      scheduleReconnect();
      return;
    }
    if (!("then" in pending)) {
      attach(pending);
      return;
    }
    opening = true;
    pending.then(
      (opened) => {
        opening = false;
        if (stopped) opened.close();
        else attach(opened);
      },
      () => {
        opening = false;
        if (!stopped) scheduleReconnect();
      },
    );
  }

  function attach(current: SocketLike) {
    socket = current;
    current.onopen = () => {
      ready = true;
      attempt = 0;
      for (const topic of topics.keys()) sendSubscribe(topic);
    };
    current.onmessage = (event) => {
      let message: { type?: string; topic?: string; id?: string; payload?: string };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type !== "event" || !message.topic || !message.id) return;
      const entry = topics.get(message.topic);
      if (!entry || (entry.last !== undefined && message.id <= entry.last)) return;
      entry.last = message.id;
      for (const listener of [...entry.listeners]) listener(message.payload ?? "");
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = undefined;
      ready = false;
      if (stopped) return;
      scheduleReconnect();
    };
  }

  return {
    subscribe(topic: string, listener: Listener): () => void {
      const entry = topics.get(topic) ?? { listeners: new Set<Listener>() };
      entry.listeners.add(listener);
      topics.set(topic, entry);
      if (entry.listeners.size === 1 && ready) sendSubscribe(topic);
      connect();
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size > 0) return;
        topics.delete(topic);
        if (ready) socket?.send(JSON.stringify({ action: "unsubscribe", topic }));
      };
    },
    close() {
      stopped = true;
      cancelTimer?.();
      socket?.close();
    },
  };
}
