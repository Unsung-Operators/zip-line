import { verifySocketGrant } from "@rakazo/adapters";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { memberMayListen, mountRealtimeSocketRoutes } from "./realtime-socket-routes.js";

const actor = { userId: "u1", spaceId: "s1", email: "a@b.c", isDeploymentOwner: false };
const threads = [
  { id: "shared", spaceId: "s1", memberUserId: null },
  { id: "mine", spaceId: "s1", memberUserId: "u1" },
  { id: "theirs", spaceId: "s1", memberUserId: "u2" },
  { id: "elsewhere", spaceId: "s2", memberUserId: null },
];
const prisma = {
  thread: {
    findFirst: async ({ where }: { where: { id: string; spaceId: string } }) =>
      threads.find((t) => t.id === where.id && t.spaceId === where.spaceId) ?? null,
  },
} as never;

describe("memberMayListen", () => {
  it("allows own user topics, own space topics and visible threads only", async () => {
    const may = (topic: string) => memberMayListen(prisma, actor, topic);
    expect(await may("chat-alerts:u1")).toBe(true);
    expect(await may("roster-user:u2")).toBe(false);
    expect(await may("space-changes:s1")).toBe(true);
    expect(await may("roster-space:s2")).toBe(false);
    expect(await may("thread:shared")).toBe(true);
    expect(await may("thread:mine")).toBe(true);
    expect(await may("thread:theirs")).toBe(false);
    expect(await may("thread:elsewhere")).toBe(false);
    expect(await may("runs:ready")).toBe(false);
    expect(await may("thread:")).toBe(false);
  });
});

describe("POST /api/realtime/ticket", () => {
  const build = (secret: string | undefined, signedIn = true) => {
    const app = new Hono();
    mountRealtimeSocketRoutes(app, {
      prisma,
      secret,
      sessionActor: async () => (signedIn ? actor : null),
      env: {} as never,
    });
    return app;
  };
  const post = (app: Hono, body?: object) =>
    app.request("/api/realtime/ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });

  it("does not exist without a secret", async () => {
    expect((await post(build(undefined))).status).toBe(404);
  });

  it("refuses an unauthenticated caller", async () => {
    expect((await post(build("k", false))).status).toBe(401);
  });

  it("mints a connect ticket, and topic grants only for readable topics", async () => {
    const app = build("k");
    const { ticket } = (await (await post(app)).json()) as { ticket: string };
    expect(verifySocketGrant("k", ticket)).toEqual({ kind: "connect", userId: "u1" });
    const ok = (await (await post(app, { topic: "thread:mine" })).json()) as { grant: string };
    expect(verifySocketGrant("k", ok.grant)).toEqual({
      kind: "topic",
      userId: "u1",
      topic: "thread:mine",
    });
    expect((await post(app, { topic: "thread:theirs" })).status).toBe(403);
    expect((await post(app, { topic: 5 })).status).toBe(400);
  });
});
