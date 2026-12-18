import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  LIST_THREADS_TOOL,
  READ_THREAD_TOOL,
  SEND_TO_THREAD_TOOL,
  START_THREAD_TOOL,
} from "../tasks/thread-tasks.js";

/** The tools an agent uses to run work in parallel on its own sub-threads. */
export const threadControlTools: ConnectorTool[] = [
  {
    name: START_THREAD_TOOL,
    description:
      "Start a sub-thread of this chat that works on a task in parallel while you carry on. It runs when one of your parallel-thread slots is free; its result comes back to this chat when it finishes, so you need not poll. Returns the threadId.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What the thread should do. Self-contained." },
        title: { type: "string", description: "Short name shown in the thread list." },
        key: { type: "string", description: "Optional unique name to find the thread by." },
      },
      required: ["prompt"],
    },
  },
  {
    name: LIST_THREADS_TOOL,
    description:
      "List your sub-threads in this chat: id, title, status (running, queued, waiting, idle, closed), last activity and the last result snippet.",
    inputSchema: {
      type: "object",
      properties: {
        includeClosed: { type: "boolean", description: "Also list closed threads." },
      },
    },
  },
  {
    name: SEND_TO_THREAD_TOOL,
    description:
      "Post a message into one of your sub-threads and queue a run there. A closed thread reopens. The result comes back to this chat.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        message: { type: "string" },
      },
      required: ["threadId", "message"],
    },
  },
  {
    name: READ_THREAD_TOOL,
    description:
      "Read recent messages of one of your sub-threads, newest page last. Pass before (a seq from nextBefore) to page back.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        limit: { type: "number", description: "Messages per page (default 10, at most 25)." },
        before: { type: "number", description: "Only messages with a lower seq." },
      },
      required: ["threadId"],
    },
  },
];
