import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import { lambdaExecutorEnabled } from "@rakazo/contracts";

type ExecutorRuntime = { handlers: BackgroundJobHandlers; stop(): Promise<void> };

const ready = Promise.withResolvers<ExecutorRuntime>();

/** True inside a Lambda function of the run executor (`RUN_EXECUTOR=lambda`): the worker then builds its job handlers and listens for nothing. */
export function inExecutorLambda(env: Record<string, string | undefined> = process.env): boolean {
  return lambdaExecutorEnabled(env) && Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
}

/** Called by the worker's startup once its handlers exist, in place of starting its job host. */
export function provideExecutorRuntime(runtime: ExecutorRuntime): void {
  ready.resolve(runtime);
}

/** Called when the worker's startup fails, so the first invocation fails with the reason. */
export function failExecutorRuntime(error: unknown): void {
  ready.reject(error);
}

export function executorRuntime(): Promise<ExecutorRuntime> {
  return ready.promise;
}
