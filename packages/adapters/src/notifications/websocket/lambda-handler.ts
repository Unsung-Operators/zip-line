import { createApiGatewayPusher } from "./api-gateway-pusher.js";
import { verifySocketTicket } from "./connect-ticket.js";
import { createDynamoSocketStores } from "./dynamo-stores.js";
import { createSocketRouter } from "./route-handler.js";
import { createTopicAuthorizer, socketOwner } from "./topic-authorization.js";

type Env = Record<string, string | undefined>;

/** The ticket rides in the `ticket` query parameter (browsers cannot set headers on a socket). */
const ticketOf = (event: { queryStringParameters?: Record<string, string | undefined> | null }) =>
  event.queryStringParameters?.ticket;

/**
 * The Lambda behind the WebSocket API's `$connect`, `$disconnect` and `$default` routes.
 * `$connect` checks the signed ticket the API issued after its own session check; each
 * subscribe is authorised per topic. Needs `DYNAMODB_TABLE`, `REALTIME_WS_ENDPOINT` and
 * `REALTIME_TICKET_SECRET`.
 */
export async function createSocketLambdaHandler(env: Env) {
  const secret = env.REALTIME_TICKET_SECRET;
  const endpoint = env.REALTIME_WS_ENDPOINT;
  const table = env.DYNAMODB_TABLE;
  if (!secret || !endpoint || !table) {
    throw new Error(
      "The socket Lambda needs REALTIME_TICKET_SECRET, REALTIME_WS_ENDPOINT and DYNAMODB_TABLE.",
    );
  }
  const { createDynamoHandle } = await import("@rakazo/dal");
  const handle = await createDynamoHandle(env);
  const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
  const stores = await createDynamoSocketStores({ doc: handle.doc, table: handle.table });
  return createSocketRouter({
    ...stores,
    pusher: await createApiGatewayPusher({ endpoint }),
    async authenticate(event) {
      const claims = verifySocketTicket(secret, ticketOf(event));
      return claims && { userId: claims.userId, owner: socketOwner(claims) };
    },
    authorize: createTopicAuthorizer({
      async threads(spaceId, threadId) {
        // Thread items are `T#<space>#Thread#<id>` / `#` (packages/dal keys.ts).
        const result = (await handle.doc.send(
          new GetCommand({
            TableName: handle.table,
            Key: { pk: `T#${spaceId}#Thread#${threadId}`, sk: "#" },
          }),
        )) as { Item?: { memberUserId?: string } };
        return result.Item ? { memberUserId: result.Item.memberUserId ?? null } : undefined;
      },
    }),
  });
}
