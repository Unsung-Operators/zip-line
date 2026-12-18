import { defineStore } from "../types.js";

/**
 * A member's MCP server row (D9, epic #1): what the server is, how to reach it, and how it is
 * shared. Health (`McpServerHealthStore`) and the bots it is assigned to
 * (`McpServerAssignmentStore`) live in their own stores; the encrypted credential is only
 * referenced by `secretId`.
 */
export type McpServerRecord = {
  readonly id: string;
  readonly spaceId: string;
  readonly userId: string;
  /** Set for a server an organization owns and shares into the member's space. */
  readonly organizationId: string | null;
  /** Unique among the member's servers in the space; never changes after creation. */
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly transport: string;
  readonly endpoint: string | null;
  readonly command: string | null;
  /** Legacy plaintext arguments; arguments now live in the secret and `hasArgs` marks them. */
  readonly args: unknown;
  readonly hasArgs: boolean;
  readonly env: unknown;
  readonly files: unknown;
  readonly headers: unknown;
  readonly secretId: string | null;
  /** The server this one is another account of. */
  readonly accountOfId: string | null;
  readonly installId: string | null;
  readonly enabled: boolean;
  readonly verbatimResults: boolean;
  readonly allSpaces: boolean;
  readonly allBots: boolean;
  /** Starts at 1 and goes up by one on every `update`. */
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type Owner = { readonly spaceId: string; readonly userId: string };

/** The fields a new server may set; omitted ones take the column defaults. */
export type McpServerCreate = Owner &
  Pick<McpServerRecord, "slug" | "name" | "transport"> &
  Partial<
    Omit<
      McpServerRecord,
      | "id"
      | "spaceId"
      | "userId"
      | "slug"
      | "name"
      | "transport"
      | "revision"
      | "createdAt"
      | "updatedAt"
    >
  >;

/** The fields `update` can change. The slug, owner and organization stay as created. */
export type McpServerChanges = Partial<
  Omit<
    McpServerRecord,
    | "id"
    | "spaceId"
    | "userId"
    | "organizationId"
    | "slug"
    | "accountOfId"
    | "installId"
    | "revision"
    | "createdAt"
    | "updatedAt"
  >
>;

export interface McpServerStore {
  /**
   * Adds a server. Returns null, writing nothing, when the member already has a server with this
   * slug in the space.
   */
  create(input: McpServerCreate): Promise<McpServerRecord | null>;
  /** The member's server, or null when it is missing or another member's. */
  get(input: Owner & { id: string }): Promise<McpServerRecord | null>;
  /** The member's servers among `ids`; unknown and other members' ids are left out. Unordered. */
  listByIds(input: Owner & { ids: readonly string[] }): Promise<McpServerRecord[]>;
  /** Every server the member holds in the space, ordered by id. */
  listForOwner(input: Owner): Promise<McpServerRecord[]>;
  /**
   * Applies the changes and bumps the revision. With `expectedRevision`, nothing changes unless the
   * server is at that revision. Returns the server afterwards, or null when it is missing, another
   * member's, or at another revision.
   *
   * Removal is not here yet: a removed server takes its assignments and sign-in sessions with it,
   * and "which bots hold this server" has no DynamoDB access pattern.
   */
  update(
    input: Owner & { id: string; changes: McpServerChanges; expectedRevision?: number },
  ): Promise<McpServerRecord | null>;
}

export const MCP_SERVER_STORE = defineStore<McpServerStore>("McpServerStore");
