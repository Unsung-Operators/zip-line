type Env = Record<string, string | undefined>;

/** Reads a Secrets Manager secret's string value. */
type ReadSecret = (arn: string) => Promise<string>;

/** The Lambda runtime ships this SDK client, so it is neither a dependency nor bundled. */
const readSecretValue: ReadSecret = async (arn) => {
  const sdk = "@aws-sdk/client-secrets-manager";
  const { SecretsManagerClient, GetSecretValueCommand } = (await import(sdk)) as {
    SecretsManagerClient: new (config: object) => { send(command: unknown): Promise<unknown> };
    GetSecretValueCommand: new (input: { SecretId: string }) => unknown;
  };
  const out = (await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: arn }),
  )) as { SecretString?: string };
  if (!out.SecretString) throw new Error("The environment secret is empty.");
  return out.SecretString;
};

let loaded: Promise<string[]> | undefined;

/**
 * `ZIPLINE_ENV_SECRET_ARN` names a Secrets Manager secret holding a JSON object of environment
 * variables (`DATABASE_URL`, `ENCRYPTION_KEY`, provider keys and so on). A Lambda function reads it
 * once per cold start, before the app starts, and sets each value that the function's own
 * environment does not already set, so secrets never sit in the function configuration or the
 * CloudFormation template. `REALTIME_WS_SECRET_ARN` likewise becomes `REALTIME_WS_SECRET`. Neither set
 * (the default) does nothing. Returns the names that were set.
 */
export function loadSecretEnv(
  env: Env = process.env,
  read: ReadSecret = readSecretValue,
): Promise<string[]> {
  const arn = env.ZIPLINE_ENV_SECRET_ARN?.trim();
  const realtimeArn = env.REALTIME_WS_SECRET_ARN?.trim();
  if (!arn && !(realtimeArn && !env.REALTIME_WS_SECRET)) return Promise.resolve([]);
  // A failed read is not cached: the next invocation tries again.
  loaded ??= (async () => {
    const set: string[] = [];
    // The stack's WebSocket grant secret: a plain string the API signs and checks grants with.
    if (realtimeArn && !env.REALTIME_WS_SECRET) {
      env.REALTIME_WS_SECRET = (await read(realtimeArn)).trim();
      set.push("REALTIME_WS_SECRET");
    }
    return arn ? [...set, ...(await loadJson(arn, env, read))] : set;
  })().catch((error: unknown) => {
    loaded = undefined;
    throw error;
  });
  return loaded;
}

function loadJson(arn: string, env: Env, read: ReadSecret): Promise<string[]> {
  return read(arn).then((text) => {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("The environment secret must be a JSON object of name: value pairs.");
    const set: string[] = [];
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(name)) continue;
      if (env[name] !== undefined && env[name] !== "") continue;
      env[name] = value;
      set.push(name);
    }
    return set;
  });
}

/** For tests: forget that the secret was read. */
export function resetSecretEnvForTests(): void {
  loaded = undefined;
}
