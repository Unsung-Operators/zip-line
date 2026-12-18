/** Looks up a thread inside a Space; undefined when it does not exist there. */
export type ThreadLookup = (
  spaceId: string,
  threadId: string,
) => Promise<{ memberUserId?: string | null } | undefined>;

/** The connection owner stored at `$connect`: the user and the Space the ticket was issued for. */
export const socketOwner = (claims: { userId: string; spaceId: string }) =>
  JSON.stringify([claims.userId, claims.spaceId]);

function parseSocketOwner(owner: string): { userId: string; spaceId: string } | null {
  try {
    const [userId, spaceId] = JSON.parse(owner) as unknown[];
    return typeof userId === "string" && typeof spaceId === "string" ? { userId, spaceId } : null;
  } catch {
    return null;
  }
}

/**
 * Whether a user may listen to a topic. The prefixes are the topics the browser can follow
 * (`threadTopic`, `chatAlertTopic`, the space, organization and roster change topics). Per-user
 * topics must name the user; Space topics must name the Space the ticket was issued for.
 * Anything else, including server-internal topics, is refused. Without a thread lookup,
 * thread topics are refused too.
 */
export function createTopicAuthorizer(options: { threads?: ThreadLookup } = {}) {
  return async function authorize(owner: string, topic: string): Promise<boolean> {
    const identity = parseSocketOwner(owner);
    if (!identity) return false;
    const { userId, spaceId } = identity;
    const cut = topic.indexOf(":");
    if (cut < 1) return false;
    const kind = topic.slice(0, cut);
    const id = topic.slice(cut + 1);
    if (!id) return false;
    switch (kind) {
      case "chat-alerts":
      case "organization-changes":
      case "roster-user":
        return id === userId;
      case "space-changes":
      case "roster-space":
        return id === spaceId;
      case "thread": {
        if (!options.threads) return false;
        const thread = await options.threads(spaceId, id);
        return (
          thread !== undefined && (thread.memberUserId == null || thread.memberUserId === userId)
        );
      }
      default:
        return false;
    }
  };
}
