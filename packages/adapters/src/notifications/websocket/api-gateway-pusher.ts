import type { ApiGatewayManagementApiClient } from "@aws-sdk/client-apigatewaymanagementapi";
import type { ConnectionPusher } from "./types.js";

/** PostToConnection against the WebSocket API's management endpoint (the `https://.../stage` URL). */
export async function createApiGatewayPusher(options: {
  endpoint: string;
  client?: Pick<ApiGatewayManagementApiClient, "send">;
}): Promise<ConnectionPusher> {
  const { ApiGatewayManagementApiClient, PostToConnectionCommand } = await import(
    "@aws-sdk/client-apigatewaymanagementapi"
  );
  const client =
    options.client ?? new ApiGatewayManagementApiClient({ endpoint: options.endpoint });
  return {
    async post(connectionId, data) {
      try {
        await client.send(
          new PostToConnectionCommand({ ConnectionId: connectionId, Data: Buffer.from(data) }),
        );
        return "ok";
      } catch (error) {
        const name = (error as { name?: string } | null)?.name;
        const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
          ?.httpStatusCode;
        if (name === "GoneException" || status === 410) return "gone";
        throw error;
      }
    },
  };
}
