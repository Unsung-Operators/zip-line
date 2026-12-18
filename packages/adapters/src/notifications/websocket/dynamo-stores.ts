import { newEventId } from "./event-id.js";
import type { ConnectionStore, EventLog } from "./types.js";

/** The slice of the DynamoDB document client the stores use. */
type DocClientLike = { send(command: never): Promise<unknown> };

type Items = {
  Item?: Record<string, unknown>;
  Items?: Record<string, unknown>[];
  LastEvaluatedKey?: Record<string, unknown>;
};

const CONNECTION_TTL_SECONDS = 2 * 60 * 60 + 5 * 60;
const EVENT_TTL_SECONDS = 10 * 60;

const connectionKey = (id: string) => `SYS#WsConn#${id}`;
const topicIndexKey = (topic: string) => `SYS#WsTopic#${topic}`;
const eventKey = (topic: string) => `SYS#WsEvent#${topic}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Connection and event items live in the main DynamoDB table under `SYS#` keys (see
 * packages/dal keys.ts), so opening a socket never touches Postgres. Connection items expire
 * on their own through the table's `ttl` attribute when a `$disconnect` never arrives.
 */
export async function createDynamoSocketStores(options: {
  doc: DocClientLike;
  table: string;
}): Promise<{ connections: ConnectionStore; events: EventLog }> {
  const { PutCommand, DeleteCommand, GetCommand, QueryCommand } = await import(
    "@aws-sdk/lib-dynamodb"
  );
  const { doc, table } = options;
  const send = async (command: unknown) => (await doc.send(command as never)) as Items;

  async function queryAll(input: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await send(
        new QueryCommand({ TableName: table, ExclusiveStartKey: start, ...input } as never),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  const connections: ConnectionStore = {
    async setOwner(connectionId, userId) {
      await send(
        new PutCommand({
          TableName: table,
          Item: {
            pk: connectionKey(connectionId),
            sk: "#",
            entity: "WsConnection",
            userId,
            ttl: nowSeconds() + CONNECTION_TTL_SECONDS,
          },
        }),
      );
    },
    async ownerOf(connectionId) {
      const found = await send(
        new GetCommand({ TableName: table, Key: { pk: connectionKey(connectionId), sk: "#" } }),
      );
      return typeof found.Item?.userId === "string" ? found.Item.userId : null;
    },
    async add(connectionId, topic) {
      await send(
        new PutCommand({
          TableName: table,
          Item: {
            pk: connectionKey(connectionId),
            sk: `Topic#${topic}`,
            gsi1pk: topicIndexKey(topic),
            gsi1sk: connectionId,
            entity: "WsSubscription",
            topic,
            connectionId,
            ttl: nowSeconds() + CONNECTION_TTL_SECONDS,
          },
        }),
      );
    },
    async removeTopic(connectionId, topic) {
      await send(
        new DeleteCommand({
          TableName: table,
          Key: { pk: connectionKey(connectionId), sk: `Topic#${topic}` },
        }),
      );
    },
    async removeConnection(connectionId) {
      const held = await queryAll({
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": connectionKey(connectionId) },
      });
      await Promise.all(
        held.map((item) =>
          send(
            new DeleteCommand({
              TableName: table,
              Key: { pk: item.pk, sk: item.sk },
            }),
          ),
        ),
      );
    },
    async connectionsFor(topic) {
      const items = await queryAll({
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :pk",
        ExpressionAttributeValues: { ":pk": topicIndexKey(topic) },
      });
      return items.map((item) => String(item.connectionId));
    },
  };

  const events: EventLog = {
    async append(topic, payload) {
      const id = newEventId();
      await send(
        new PutCommand({
          TableName: table,
          Item: {
            pk: eventKey(topic),
            sk: id,
            entity: "WsEvent",
            payload,
            ttl: nowSeconds() + EVENT_TTL_SECONDS,
          },
        }),
      );
      return { id, payload };
    },
    async since(topic, afterId, limit) {
      const page = await send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: afterId ? "pk = :pk AND sk > :after" : "pk = :pk",
          ExpressionAttributeValues: afterId
            ? { ":pk": eventKey(topic), ":after": afterId }
            : { ":pk": eventKey(topic) },
          Limit: limit,
          ConsistentRead: true,
        }),
      );
      return (page.Items ?? []).map((item) => ({
        id: String(item.sk),
        payload: String(item.payload),
      }));
    },
  };

  return { connections, events };
}
