import type { SocketLike } from "./realtime-socket.js";

type Fetcher = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  json(): Promise<{ ticket?: string; grant?: string }>;
}>;

/**
 * Wires `createRealtimeSocket` to the API: a connect ticket from `POST /api/realtime/ticket`
 * goes in the socket URL, and each topic's grant comes from the same route.
 */
export function realtimeSocketOptions(options: {
  /** The WebSocket API's `wss://` URL. */
  socketUrl: string;
  /** Base URL of the API, without a trailing slash. */
  apiUrl: string;
  fetcher: Fetcher;
  headers?: Record<string, string>;
  createSocket(url: string): SocketLike;
}) {
  const post = async (body?: object) => {
    const response = await options.fetcher(`${options.apiUrl}/api/realtime/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error("Realtime ticket refused.");
    return response.json();
  };
  return {
    async open() {
      const { ticket } = await post();
      if (!ticket) throw new Error("No realtime ticket.");
      const url = new URL(options.socketUrl);
      url.searchParams.set("ticket", ticket);
      return options.createSocket(url.toString());
    },
    async grantFor(topic: string) {
      return (await post({ topic })).grant;
    },
  };
}
