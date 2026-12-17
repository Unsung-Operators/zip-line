/**
 * The chats the thread contracts run against, built by each backend's own fixture: a Space of two
 * members (`ada` and `bea`), one shared bot with its main chat, and one private bot with a main
 * chat per member.
 */
export type ThreadWorld = {
  spaceId: string;
  ada: string;
  bea: string;
  sharedBotId: string;
  sharedMain: string;
  adaPrivateMain: string;
  beaPrivateMain: string;
  /** Writes a message into a chat, as the message store would, and returns its id. */
  addMessage(threadId: string, seq: number, createdAt?: Date): Promise<string>;
  cleanup(): Promise<void>;
};
