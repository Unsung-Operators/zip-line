import { defineStore } from "../types.js";

/**
 * Metadata of a stored file (D8, epic #1). The bytes live in the object store under `storageKey`;
 * this record is what the app knows about them. Every operation takes the space and only sees its
 * artifacts, so an id from another space finds nothing.
 */
export type ArtifactRecord = {
  readonly id: string;
  readonly spaceId: string;
  readonly botId: string | null;
  readonly groupId: string | null;
  /** The user whose action stored the file. */
  readonly userId: string;
  readonly runId: string | null;
  /** Set on files from a member's private chat; only that member sees them. */
  readonly memberUserId: string | null;
  readonly name: string;
  readonly description: string | null;
  readonly mimeType: string;
  readonly size: number;
  readonly hash: string;
  readonly storageKey: string;
  /** Null on the first version; that row's id is the family's stable id. */
  readonly rootArtifactId: string | null;
  readonly version: number;
  readonly createdAt: Date;
};

export type NewArtifact = {
  readonly spaceId: string;
  readonly userId: string;
  readonly botId?: string | null;
  readonly groupId?: string | null;
  readonly runId?: string | null;
  readonly memberUserId?: string | null;
  readonly name: string;
  readonly description?: string | null;
  readonly mimeType: string;
  readonly size: number;
  readonly hash: string;
  readonly storageKey: string;
  readonly rootArtifactId?: string | null;
  readonly version?: number;
};

export interface ArtifactStore {
  /** The artifact, or undefined when the space has none with that id. */
  get(spaceId: string, id: string): Promise<ArtifactRecord | undefined>;
  /** The space's artifacts among `ids` (unknown ids are skipped; order is not guaranteed). */
  getMany(spaceId: string, ids: readonly string[]): Promise<ArtifactRecord[]>;
  create(input: NewArtifact): Promise<ArtifactRecord>;
  /** Deletes the metadata and returns what was deleted; undefined when the space has no such artifact. */
  remove(spaceId: string, id: string): Promise<ArtifactRecord | undefined>;
}

export const ARTIFACT_STORE = defineStore<ArtifactStore>("ArtifactStore");
