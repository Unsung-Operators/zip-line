import type { AgentHomeStore, TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { RemoteDiskAgentHomeStore, unwrapObjectAgentHomeStore } from "@rakazo/adapters";
import { emailCopyAvailable } from "@rakazo/auth";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { finishStalledOrganizationDeletions } from "../account/account-deletion.js";
import { homeRetentionSweep } from "../computers/home-retention.js";
import { emailErrorLogger } from "../email/email.js";
import { sendReferralEmails } from "../email/referral-email.js";
import { startScheduledSweep } from "./hourly-sweep.js";

type DeletionDeps = Parameters<typeof finishStalledOrganizationDeletions>[0];

/**
 * Starts the API's three housekeeping sweeps (referral emails, saved-home retention, stalled
 * organization deletion): hourly timers by default, bus-triggered with `SWEEP_MODE=scheduled`.
 * Returns one function that stops them all.
 */
export async function startAppSweeps(deps: {
  email: TransactionalEmailProvider | undefined;
  billing: { referralsEnabled?: boolean; sync(customerId: string): Promise<void> } | undefined;
  prisma: PrismaClient;
  home: AgentHomeStore;
  appUrl: string;
  origin: string;
  secret: string;
  onEmailError: (error: unknown) => void;
  deletion: DeletionDeps;
}) {
  const { email, billing, prisma, home, appUrl, onEmailError } = deps;
  const stops: Array<() => Promise<void>> = [];
  if (email && billing?.referralsEnabled && emailCopyAvailable("referral")) {
    const sweep = sendReferralEmails({
      prisma,
      email,
      appUrl,
      origin: deps.origin,
      secret: deps.secret,
      onError: onEmailError,
    });
    stops.push(await startScheduledSweep("referral-emails", sweep, onEmailError));
  }
  // Self-hosted deployments without billing keep every saved home.
  if (
    email &&
    billing &&
    (unwrapObjectAgentHomeStore(home) || home instanceof RemoteDiskAgentHomeStore)
  ) {
    const onError = emailErrorLogger("saved home retention failed");
    const sweep = homeRetentionSweep({
      prisma,
      email,
      appUrl,
      syncBilling: (customerId) => billing.sync(customerId),
      remoteDiskHome: home instanceof RemoteDiskAgentHomeStore ? home : undefined,
      onError,
    });
    stops.push(await startScheduledSweep("home-retention", sweep, onError));
  }
  stops.push(
    await startScheduledSweep(
      "organization-deletions",
      finishStalledOrganizationDeletions(deps.deletion),
      (error) => getLogger().error("stalled organization deletion failed", error),
    ),
  );
  return async () => {
    for (const stop of stops) await stop();
  };
}
