import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import { lambdaExecutorEnabled } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";

type ExecutorRuntime = {
  handlers: BackgroundJobHandlers;
  stop(): Promise<void>;
  /** Waits for the continuation messages a run published, so the function does not end first. */
  settled(): Promise<void>;
  /** Tells the runs of an invocation how long it has left (S4, #15). */
  beginInvocation(remainingMs: number): void;
};

let provide!: (runtime: ExecutorRuntime) => void;
let fail!: (error: unknown) => void;
const ready = new Promise<ExecutorRuntime>((resolve, reject) => {
  provide = resolve;
  fail = reject;
});
// A failed startup rejects on the first invocation; with no invocation yet it is not unhandled.
void bestEffort("run executor startup", ready);

/** True inside a Lambda function of the run executor (`RUN_EXECUTOR=lambda`): the worker then builds its job handlers and listens for nothing. */
export function inExecutorLambda(env: Record<string, string | undefined> = process.env): boolean {
  return lambdaExecutorEnabled(env) && Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
}

/** Called by the worker's startup once its handlers exist, in place of starting its job host. */
export function provideExecutorRuntime(runtime: ExecutorRuntime): void {
  provide(runtime);
}

/** Called when the worker's startup fails, so the first invocation fails with the reason. */
export function failExecutorRuntime(error: unknown): void {
  fail(error);
}

export function executorRuntime(): Promise<ExecutorRuntime> {
  return ready;
}
