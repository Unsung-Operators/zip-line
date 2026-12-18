import type { PinnedMessage } from "@rakazo/contracts";
import { MessageBlock, MessageRole } from "@rakazo/contracts";
import { ClientError, canPinMessage } from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { MessageStore, StoredMessageRecord } from "@rakazo/dal";
import { createPostgresMessageStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";
import { withoutPeerRunMessages } from "./thread-message-pages.js";

const maxPins = 20;

type PinRow = StoredMessageRecord;

function pinPreview(row: PinRow): PinnedMessage | null {
  const role = MessageRole.safeParse(row.role);
  const stored = readMessageBlocks(row);
  const blocks = MessageBlock.array().safeParse(stored.blocks);
  if (
    !role.success ||
    !stored.intact ||
    !blocks.success ||
    !canPinMessage({ ...row, blocks: blocks.data })
  )
    return null;
  const preview = messageReplyPreview(blocks.data, role.data);
  return {
    messageId: row.id,
    text: preview.text,
    ...(preview.attachment?.kind === "image" ? { image: true } : {}),
  };
}

/**
 * Pins hidden from the chat (peer and background runs) or edited so they no longer qualify do not
 * count against the limit.
 */
function pinRules(prisma: PrismaClient) {
  return {
    limit: maxPins,
    pinnable: (row: PinRow) => pinPreview(row) !== null,
    visible: async (rows: PinRow[]) =>
      (await withoutPeerRunMessages(prisma, rows)).filter((row) => pinPreview(row) !== null),
  };
}

async function visiblePins(prisma: PrismaClient, rows: PinRow[]) {
  const visible = await withoutPeerRunMessages(prisma, rows);
  return visible.flatMap((row) => pinPreview(row) ?? []);
}

export async function listMessagePins(
  prisma: PrismaClient,
  threadId: string,
  store: MessageStore = createPostgresMessageStore(prisma),
) {
  return visiblePins(prisma, await store.listPinned({ threadId }, maxPins));
}

export async function setMessagePin(
  prisma: PrismaClient,
  threadId: string,
  messageId: string,
  pinned: boolean,
  store: MessageStore = createPostgresMessageStore(prisma),
) {
  const result = await store.setPinned({ threadId }, messageId, pinned, pinRules(prisma));
  if (result === "not_found") throw new ClientError("NOT_FOUND", "Message not found.");
  if (result === "limit_reached") {
    throw new ClientError("CONFLICT", "Unpin a message before adding another.");
  }
}
