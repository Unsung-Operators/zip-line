import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

type ThreadRead = { messages: { role: string }[]; run?: { status: string } | null };

test("reply in thread starts a thread and the run answers inside it", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `reply-thread-${stamp}@rakazo.test`, "password12", "Reply Thread");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const transcript = page.getByTestId("transcript");

  const parentText = `thread-parent-${stamp}`;
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(parentText);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const parentRow = transcript.locator("[data-message-id]").filter({ hasText: parentText }).first();
  await expect(parentRow).toBeVisible({ timeout: 20_000 });
  // Let the main chat's own answer land first, so the later count is stable.
  await expect(transcript.getByTestId("message-bot-bubble")).not.toHaveCount(0, {
    timeout: 45_000,
  });
  const mainBotBubbles = await transcript.getByTestId("message-bot-bubble").count();

  await parentRow.hover();
  await parentRow.getByTestId("message-hover-rail").getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Reply in thread" }).click();

  // The thread takes the place of the main chat; there is no dialog.
  const bar = page.getByTestId("sub-thread-bar");
  await expect(bar).toBeVisible();
  await expect(page.getByTestId("sub-thread-dialog")).toHaveCount(0);
  // The thread quotes the message it started from.
  await expect(bar.getByTestId("sub-thread-quote")).toContainText(parentText);
  await expect(transcript.getByText(parentText)).toHaveCount(0);

  const inThread = `in-thread-${stamp}`;
  // Opening the thread swaps the composer's draft key once the thread's snapshot lands, which
  // remounts the composer and drops a draft typed just before. Retype until it sticks.
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(async () => {
    await composer.fill(inThread);
    await expect(send).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await send.click();
  await expect(transcript.locator("[data-message-id]").filter({ hasText: inThread })).toBeVisible({
    timeout: 20_000,
  });
  // The run answers in the thread, through the normal chat view.
  await expect(transcript.getByTestId("message-bot-bubble")).not.toHaveCount(0, {
    timeout: 45_000,
  });
  await captureScreenshot(page, testInfo, "reply-in-thread-in-place");

  // Back to the main chat: the thread's reply never landed there, and the parent carries the marker.
  await bar.getByTestId("sub-thread-back").click();
  await expect(bar).toHaveCount(0);
  await expect(parentRow.getByTestId("sub-thread-marker")).toBeVisible();
  await expect(transcript.getByText(inThread)).toHaveCount(0);
  await expect(transcript.getByTestId("message-bot-bubble")).toHaveCount(mainBotBubbles);

  // The marker opens the thread in place again.
  await parentRow.getByTestId("sub-thread-marker").click();
  await expect(page.getByTestId("sub-thread-bar")).toBeVisible();
  await expect(
    transcript.getByTestId("message-user-bubble").filter({ hasText: inThread }),
  ).toBeVisible();

  // The open thread's title is visible (an unnamed thread shows the start of its first
  // message), and the selector lists the main chat, marks the open thread, and switches back.
  await expect(page.getByTestId("sub-thread-title")).toHaveText(parentText);
  // The name is plain text; the pencil swaps it for an input, and Escape cancels the edit.
  await page.getByTestId("sub-thread-rename").click();
  await page.getByTestId("sub-thread-title").fill("discarded name");
  await page.getByTestId("sub-thread-title").press("Escape");
  await expect(page.getByTestId("sub-thread-title")).toHaveText(parentText);
  // The sidebar lists the bot's open threads under its row; the open one is the current one.
  const sidebarThreads = page.getByTestId("bot-threads");
  if (!(await sidebarThreads.isVisible())) await page.getByTestId("bot-threads-toggle").click();
  await expect(sidebarThreads.getByTestId("sidebar-thread-open")).toHaveAttribute(
    "aria-current",
    "true",
  );
  // Clicking the bot opens its main chat.
  await page.locator(`[data-roster-bot-id="${botId}"]`).click();
  await expect(page.getByTestId("sub-thread-bar")).toHaveCount(0);
  await expect(parentRow.getByTestId("sub-thread-marker")).toBeVisible();
  await expect(transcript.getByText(inThread)).toHaveCount(0);

  // An empty thread tied to no message, opened from the sidebar. At a phone width the bar sits
  // below the floating header, so its buttons are not covered.
  const empty = await rpc<{ threadId: string }>(page, "subThreads/create", { botId });
  await page.reload();
  expect(empty.threadId).toBeTruthy();
  // The expansion is remembered across the reload; the untitled thread is listed last.
  await expect(page.getByTestId("bot-threads")).toBeVisible();
  await page.getByTestId("sidebar-thread-open").last().click();
  await page.setViewportSize({ width: 400, height: 800 });
  await expect(page.getByTestId("sub-thread-bar")).toBeVisible();
  await expect(page.getByTestId("sub-thread-quote")).toHaveCount(0);
  await page.getByTestId("sub-thread-actions").click();
  await expect(page.getByRole("menuitem", { name: "Close thread" })).toBeVisible();
  await page.keyboard.press("Escape");
  const header = await page.getByTestId("chat-header").boundingBox();
  const back = await page.getByTestId("sub-thread-back").boundingBox();
  expect(back?.y ?? 0).toBeGreaterThanOrEqual((header?.y ?? 0) + (header?.height ?? 0) - 1);
  await captureScreenshot(page, testInfo, "new-thread-mobile");
  await page.screenshot({
    path: path.resolve(
      import.meta.dirname,
      "../../test-results/e2e-screenshots/new-thread-mobile.png",
    ),
  });

  // The same open thread at desktop width: the bar still sits below the header.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId("sub-thread-bar")).toBeVisible();
  const desktopHeader = await page.getByTestId("chat-header").boundingBox();
  const desktopBack = await page.getByTestId("sub-thread-back").boundingBox();
  expect(desktopBack?.y ?? 0).toBeGreaterThanOrEqual(
    (desktopHeader?.y ?? 0) + (desktopHeader?.height ?? 0) - 1,
  );
  await captureScreenshot(page, testInfo, "new-thread-desktop");
  await page.screenshot({
    path: path.resolve(
      import.meta.dirname,
      "../../test-results/e2e-screenshots/new-thread-desktop.png",
    ),
  });
  await page.getByTestId("sub-thread-back").click();
  await expect(page.getByTestId("sub-thread-bar")).toHaveCount(0);

  const threads = await rpc<{ threadId: string; parentMessageId: string | null }[]>(
    page,
    "subThreads/list",
    { botId, state: "all" },
  );
  expect(threads).toHaveLength(2);
  expect(threads.filter((thread) => thread.parentMessageId === null)).toHaveLength(1);
  const read = await rpc<ThreadRead>(page, "threads/get", {
    botId,
    subThreadId: threads.find((thread) => thread.parentMessageId)?.threadId,
  });
  expect(read.messages.some((message) => message.role === "bot")).toBe(true);

  // "New thread" sits under the bot's list: it starts an empty thread, opens it and marks it current.
  const rows = page.getByTestId("bot-threads").getByTestId("sidebar-thread");
  const before = await rows.count();
  await page.getByTestId("sidebar-new-thread").click();
  await expect(page.getByTestId("sub-thread-bar")).toBeVisible();
  await expect(rows).toHaveCount(before + 1);
  await expect(page.getByTestId("bot-threads").locator('[aria-current="true"]')).toHaveCount(1);
  await captureScreenshot(page, testInfo, "sidebar-new-thread");
});
