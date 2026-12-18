/** The browser WebSocket surface the client uses; tests pass a fake. */
export type SocketLike = {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
};

type RealtimeSocketOptions = {
  /** Opens a socket; may fetch a fresh connect ticket first. A rejection counts as a drop. */
  open(): SocketLike | Promise<SocketLike>;
  /** The API's signed permission for a topic, sent with each subscribe. */
  grantFor?(topic: string): Promise<string | undefined>;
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

  const write = (current: SocketLike | undefined, topic: string, grant?: string) => {
    const since = topics.get(topic)?.last;
    current?.send(
      JSON.stringify({
        action: "subscribe",
        topic,
        ...(since ? { since } : {}),
        ...(grant ? { grant } : {}),
      }),
    );
  };

  /** Without `grantFor` the frame goes out at once, as before. */
  const sendSubscribe = (topic: string) => {
    if (!options.grantFor) return write(socket, topic);
    const current = socket;
    options.grantFor(topic).then(
      (grant) => {
        if (socket === current && topics.has(topic)) write(current, topic, grant);
      },
      () => {}, // No grant, no subscribe; the next reconnect asks again.
    );
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    const delay = Math.min(max, base * 2 ** attempt);
    attempt += 1;
    cancelTimer = setTimer(connect, delay);
  };

  let opening = false;
  function connect() {
    if (stopped || socket || opening) return;
    let opened: SocketLike | Promise<SocketLike>;
    try {
      opened = options.open();
    } catch {
      return scheduleReconnect();
    }
    if (!(opened instanceof Promise)) return attach(opened);
    opening = true;
    opened.then(
      (current) => {
        opening = false;
        if (stopped) return current.close();
        attach(current);
      },
      () => {
        opening = false;
        scheduleReconnect();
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
