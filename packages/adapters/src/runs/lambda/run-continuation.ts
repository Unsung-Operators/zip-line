import {
  deploymentRunSize,
  isLargerRunSize,
  runAutoUpsizeEnabled,
  runContinueAt,
  runFunctionTimeoutMs,
  runUpsizeTools,
  workRunSize,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

/** What the executor tells one run about the invocation it is running in. */
export interface RunYield {
  /** Aborts when the turn should checkpoint at its next step boundary and continue in a new invocation. */
  signal: AbortSignal;
  /** Text to give the model instead of running `toolName`, or undefined to run it. */
  holdTool(toolName: string): string | undefined;
}

const UPSIZE_HOLD_TEXT =
  "Not run: this run is moving to a larger machine for work tools. Call this tool again, with the same arguments, in your next step.";

/**
 * Run continuation across Lambda invocations (S4, #15). The executor function sets a deadline per
 * invocation, 80% of the function timeout by default. When it passes, or when a small run makes its
 * first work tool call, the turn ends at its next step boundary through the existing hand-back
 * (the same path a stopping worker uses): every step so far is checkpointed, the run is queued and
 * `run.continue` goes to the bus, so the next invocation resumes with the next model call. A step is
 * only ever started before the deadline, never in the margin after it.
 */
export class RunContinuations {
  private deadlineAt: number | undefined;
  private readonly upsizing = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: Record<string, string | undefined>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Called by the executor function when an invocation begins, with the milliseconds Lambda says it
   * has left (`context.getRemainingTimeInMillis()`). The turn yields once the share of the timeout
   * left to spare is all that remains.
   */
  beginInvocation(remainingMs: number): void {
    const timeout = runFunctionTimeoutMs(this.env);
    const reserve = timeout * (1 - runContinueAt(this.env));
    this.deadlineAt = this.now() + Math.max(0, Math.min(remainingMs, timeout) - reserve);
  }

  /** The yield signal and tool hold of a run starting a turn here; undefined outside an invocation. */
  async yieldFor(runId: string): Promise<RunYield | undefined> {
    const deadlineAt = this.deadlineAt;
    if (deadlineAt === undefined) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadlineAt - this.now()));
    timer.unref?.();
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const target = await this.upsizeTarget(runId);
    const tools = new Set(runUpsizeTools(this.env));
    return {
      signal: controller.signal,
      holdTool: (toolName) => {
        // Held once: when the hand-back fails the turn goes on here and the tool runs.
        if (!target || this.upsizing.has(runId) || !tools.has(toolName)) return undefined;
        this.upsizing.set(runId, target);
        controller.abort();
        return UPSIZE_HOLD_TEXT;
      },
    };
  }

  /** The turn is handed back: a run held for a work tool takes the work tier before it is queued. */
  async handingBack(runId: string): Promise<void> {
    const target = this.upsizing.get(runId);
    if (!target) return;
    this.upsizing.delete(runId);
    await runAsSystem("run upsize", () =>
      this.prisma.run.update({ where: { id: runId }, data: { runSize: target } }),
    );
  }

  /**
   * The work tier when this run is on the deployment default, no thread or bot sets a size, and the
   * work tier is larger. A manual size (thread, bot, or a webhook call that differs from the
   * default) is never changed.
   */
  private async upsizeTarget(runId: string): Promise<string | undefined> {
    if (!runAutoUpsizeEnabled(this.env)) return undefined;
    const work = workRunSize(this.env);
    if (!work) return undefined;
    const run = await runAsSystem("run upsize", () =>
      this.prisma.run.findUnique({
        where: { id: runId },
        select: {
          runSize: true,
          thread: { select: { runSize: true } },
          bot: { select: { runSize: true } },
        },
      }),
    );
    if (!run || run.thread.runSize || run.bot.runSize) return undefined;
    const base = deploymentRunSize(this.env);
    if (run.runSize && run.runSize !== base) return undefined;
    return isLargerRunSize(work, base) ? work : undefined;
  }
}
