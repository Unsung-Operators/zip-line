import { defineStore } from "../types.js";

/**
 * A page a bot made (D8, epic #1): its identity, who reaches it and which version is current.
 * The share-link fields (token hash, sealed secret) are not here; they follow with page sharing.
 * Every operation takes the space and only sees its pages.
 */
export type PageRecord = {
  readonly id: string;
  readonly spaceId: string;
  /** The owner. */
  readonly userId: string;
  readonly botId: string | null;
  readonly groupId: string | null;
  /** Set on pages from a member's private chat; only that chat reaches them. */
  readonly memberUserId: string | null;
  readonly title: string;
  readonly icon: string | null;
  readonly iconColor: string | null;
  readonly visibility: string;
  readonly pinnedAt: Date | null;
  readonly currentVersion: number;
  readonly createdAt: Date;
  /** Moves when the content or title changes; pinning or sharing is not an update. */
  readonly updatedAt: Date;
};

/** One saved version of a page: its source, and the source compiled for the viewer. */
export type PageVersionRecord = {
  readonly id: string;
  readonly pageId: string;
  readonly version: number;
  readonly title: string;
  readonly source: string;
  readonly code: string;
  /** Named images the source uses; JSON, as stored. */
  readonly images: unknown;
  /** What this version may ask its host for. */
  readonly abilities: readonly string[];
  readonly createdAt: Date;
};

type PageVersionContent = {
  readonly source: string;
  readonly code: string;
  readonly images?: unknown;
  readonly abilities?: readonly string[];
};

type NewPage = PageVersionContent & {
  readonly spaceId: string;
  readonly userId: string;
  readonly botId?: string | null;
  readonly groupId?: string | null;
  readonly memberUserId?: string | null;
  readonly title: string;
  readonly icon?: string | null;
  readonly iconColor?: string | null;
  readonly visibility?: string;
};

type NewPageVersion = PageVersionContent & {
  readonly spaceId: string;
  readonly pageId: string;
  /** The page's current version the caller built on; a newer one makes the save fail. */
  readonly expectedVersion: number;
  /** A new title for the page and this version; the page's own title otherwise. */
  readonly title?: string;
};

/** What a chat reaches: its bot's pages and its group's, minus other members' private ones. */
export type PageScope = {
  readonly spaceId: string;
  /** The owner whose pages these are. */
  readonly userId: string;
  readonly botId: string;
  readonly groupId: string | null;
  /** The member in a private chat, who also reaches the pages made there. */
  readonly memberUserId: string | null;
};

type PageListOptions = {
  /** Case-insensitive match inside the title. */
  readonly titleContains?: string;
  /** Continue after this page of a previous list (its `updatedAt` and id). */
  readonly after?: { readonly updatedAt: Date; readonly id: string };
  readonly limit: number;
};

export type PageListItem = Pick<PageRecord, "id" | "title" | "visibility" | "updatedAt">;

export interface PageStore {
  /** The page, or undefined when the space has none with that id. */
  get(spaceId: string, id: string): Promise<PageRecord | undefined>;
  /** One saved version of the page; undefined when the page or the version does not exist. */
  getVersion(
    spaceId: string,
    pageId: string,
    version: number,
  ): Promise<PageVersionRecord | undefined>;
  /** Every saved version of the page, newest first; empty when the page does not exist. */
  listVersions(spaceId: string, pageId: string): Promise<PageVersionRecord[]>;
  /** The pages the scope reaches, most recently updated first (ties: higher id first). */
  listReachable(scope: PageScope, options: PageListOptions): Promise<PageListItem[]>;
  /** Makes the page with its first version (1), as one write. */
  create(input: NewPage): Promise<{ page: PageRecord; version: PageVersionRecord }>;
  /**
   * Saves the next version of a page and makes it current, as one write. Undefined when the page
   * does not exist or its current version is no longer `expectedVersion` (someone saved first).
   */
  saveVersion(
    input: NewPageVersion,
  ): Promise<{ page: PageRecord; version: PageVersionRecord } | undefined>;
  /** Deletes the page and all its versions; false when the space has no such page. */
  remove(spaceId: string, id: string): Promise<boolean>;
}

export const PAGE_STORE = defineStore<PageStore>("PageStore");
