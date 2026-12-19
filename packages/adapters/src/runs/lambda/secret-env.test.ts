import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSecretEnv, resetSecretEnvForTests } from "./secret-env.js";

beforeEach(() => resetSecretEnvForTests());

describe("loadSecretEnv", () => {
  it("does nothing without ZIPLINE_ENV_SECRET_ARN", async () => {
    const read = vi.fn();
    const env: Record<string, string | undefined> = {};
    expect(await loadSecretEnv(env, read)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(env).toEqual({});
  });

  it("sets the secret's variables once, without replacing what the function sets", async () => {
    const read = vi.fn(async () =>
      JSON.stringify({
        DATABASE_URL: "postgres://db",
        ENCRYPTION_KEY: "k",
        NODE_ENV: "dev",
        n: "x",
        PORT: 5,
      }),
    );
    const env: Record<string, string | undefined> = {
      ZIPLINE_ENV_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:1:secret:x",
      NODE_ENV: "production",
    };
    expect((await loadSecretEnv(env, read)).sort()).toEqual(["DATABASE_URL", "ENCRYPTION_KEY"]);
    expect(env).toMatchObject({
      DATABASE_URL: "postgres://db",
      ENCRYPTION_KEY: "k",
      NODE_ENV: "production",
    });
    expect(env.n).toBeUndefined();
    expect(env.PORT).toBeUndefined();
    await loadSecretEnv(env, read);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads the realtime grant secret as REALTIME_WS_SECRET", async () => {
    const read = vi.fn(async () => "grant-secret\n");
    const env: Record<string, string | undefined> = { REALTIME_WS_SECRET_ARN: "arn:ws" };
    expect(await loadSecretEnv(env, read)).toEqual(["REALTIME_WS_SECRET"]);
    expect(env.REALTIME_WS_SECRET).toBe("grant-secret");
  });

  it("retries after a failed read and rejects a secret that is not an object", async () => {
    const env: Record<string, string | undefined> = { ZIPLINE_ENV_SECRET_ARN: "arn" };
    await expect(loadSecretEnv(env, async () => "[1]")).rejects.toThrow(/JSON object/);
    await expect(loadSecretEnv(env, async () => '{"A":"1"}')).resolves.toEqual(["A"]);
  });
});
