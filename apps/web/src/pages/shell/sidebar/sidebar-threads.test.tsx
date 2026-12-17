// @vitest-environment jsdom

import type { SubThreadView } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sortClosedThreads } from "./closed-threads-dialog";
import {
  activeThreadCount,
  BotThreads,
  botRowThreadOpen,
  orderSidebarThreads,
} from "./sidebar-threads";

const thread = (id: string, over: Partial<SubThreadView> = {}): SubThreadView => ({
  threadId: id,
  botId: "bot",
  parentThreadId: "main",
  parentMessageId: null,
  key: null,
  title: id,
  closedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  messageCount: 0,
  ...over,
});

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (props: Partial<Parameters<typeof BotThreads>[0]>) =>
  act(async () =>
    root.render(
      <BotThreads
        botId="bot"
        threads={[]}
        expanded
        currentId={undefined}
        onToggle={vi.fn()}
        onOpen={vi.fn()}
        onRename={vi.fn()}
        onClose={vi.fn()}
        onNew={vi.fn()}
        {...props}
      />,
    ),
  );

it("puts running and queued threads first and never lists closed ones", () => {
  const ordered = orderSidebarThreads([
    thread("idle"),
    thread("closed", { closedAt: "2026-02-01T00:00:00.000Z" }),
    thread("queued", { runState: "queued" }),
    thread("running", { runState: "running" }),
  ]);
  expect(ordered.map((item) => item.threadId)).toEqual(["queued", "running", "idle"]);
  expect(activeThreadCount(ordered)).toBe(2);
});

it("labels active threads, highlights the current one and opens on click", async () => {
  const onOpen = vi.fn();
  await render({
    threads: [
      thread("a", { runState: "running" }),
      thread("b", { runState: "queued" }),
      thread("c"),
    ],
    currentId: "c",
    onOpen,
  });
  expect(container.querySelectorAll('[data-testid="sub-thread-running"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-testid="sub-thread-queued"]')).toHaveLength(1);
  const rows = [...container.querySelectorAll<HTMLElement>('[data-testid="sidebar-thread-open"]')];
  expect(rows.map((row) => row.getAttribute("aria-current"))).toEqual([null, null, "true"]);
  await act(async () => rows[2]?.click());
  expect(onOpen).toHaveBeenCalledWith("c");
});

it("lists every open thread inside one scrolling list", async () => {
  await render({ threads: Array.from({ length: 12 }, (_, i) => thread(`t${i}`)) });
  const list = container.querySelector('[data-testid="bot-threads"]');
  expect(list?.querySelectorAll('[data-testid="sidebar-thread"]')).toHaveLength(12);
});

it("collapsed, shows only a running count, or nothing when none run", async () => {
  await render({
    expanded: false,
    threads: [thread("a", { runState: "running" }), thread("b", { runState: "queued" })],
  });
  expect(container.querySelector('[data-testid="bot-threads"]')).toBeNull();
  expect(container.querySelector('[data-testid="bot-threads-count"]')?.textContent).toBe(
    "2 running",
  );
  await render({ expanded: false, threads: [thread("a")] });
  expect(container.textContent).toBe("");
});

it("sorts closed threads newest activity first", () => {
  const closedAt = "2026-02-01T00:00:00.000Z";
  const sorted = sortClosedThreads([
    thread("old", { closedAt, lastActivityAt: "2026-01-02T00:00:00.000Z" }),
    thread("new", { closedAt, lastActivityAt: "2026-01-09T00:00:00.000Z" }),
    thread("open"),
  ]);
  expect(sorted.map((item) => item.threadId)).toEqual(["new", "old"]);
});

it("renders a New thread button below the list, even with no threads, and calls onNew", async () => {
  const onNew = vi.fn();
  await render({ threads: [], onNew });
  const button = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-thread"]');
  expect(button?.textContent).toBe("New thread");
  expect(container.querySelector('[data-testid="bot-threads"]')?.contains(button)).toBe(false);
  await act(async () => button?.click());
  expect(onNew).toHaveBeenCalledTimes(1);
});

it("marks only the thread row active while a thread is open", () => {
  expect(botRowThreadOpen(true, "t1")).toBe(true);
  expect(botRowThreadOpen(true, undefined)).toBe(false);
  expect(botRowThreadOpen(false, "t1")).toBe(false);
});

it("marks the current thread row with aria-current and no other row", async () => {
  await render({ threads: [thread("a"), thread("b")], currentId: "b" });
  const current = container.querySelectorAll('[data-testid="sidebar-thread-open"][aria-current]');
  expect(current).toHaveLength(1);
  expect(current[0]?.textContent).toContain("b");
});

it("orders the sidebar alphabetically after the running threads", () => {
  const ordered = orderSidebarThreads([
    thread("c", { title: "Charlie" }),
    thread("a", { title: "alpha" }),
    thread("r", { title: "Zed", runState: "running" }),
    thread("u", { title: null }),
  ]);
  expect(ordered.map((item) => item.threadId)).toEqual(["r", "a", "c", "u"]);
});

it("lists open threads of bots in every sidebar space and remembers each thread's space", async () => {
  const { groupOpenThreads, sidebarThreadSpaces } = await import("./use-sidebar-threads");
  expect(
    sidebarThreadSpaces([
      { spaceId: "personal", bots: [{ kind: "bot" }] },
      { spaceId: "dev", bots: [{ kind: "group" }, { kind: "bot" }] },
      { spaceId: "dev", bots: [{ kind: "bot" }] },
      { spaceId: "empty", bots: [] },
      { spaceId: null, bots: [{ kind: "bot" }] },
    ]),
  ).toEqual(["personal", "dev"]);
  const { byBot, spaceOf } = groupOpenThreads([
    { spaceId: "personal", threads: [thread("a", { botId: "p" })] },
    {
      spaceId: "dev",
      threads: [
        thread("b", { botId: "d" }),
        thread("c", { botId: "d", closedAt: "2026-01-02T00:00:00.000Z" }),
      ],
    },
    { spaceId: "other", threads: undefined },
  ]);
  expect(byBot.get("p")?.map((t) => t.threadId)).toEqual(["a"]);
  expect(byBot.get("d")?.map((t) => t.threadId)).toEqual(["b"]);
  expect(spaceOf.get("b")).toBe("dev");
  expect(spaceOf.has("c")).toBe(false);
});
