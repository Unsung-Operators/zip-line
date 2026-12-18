import { defineStore } from "../types.js";

/** An organization (the auth library's `organization` row). Members and billing live elsewhere. */
export type OrganizationRecord = {
  readonly id: string;
  readonly name: string;
  /** Unique across organizations; never changes after creation. */
  readonly slug: string;
  readonly logo: string | null;
  readonly metadata: string | null;
  /** Email domains new members must be on; empty lets anyone in. */
  readonly allowedDomains: readonly string[];
  readonly createdAt: Date;
};

export type OrganizationCreate = Pick<OrganizationRecord, "name" | "slug"> &
  Partial<Pick<OrganizationRecord, "logo" | "metadata" | "allowedDomains" | "createdAt">> & {
    readonly id?: string;
  };

export type OrganizationChanges = Partial<
  Pick<OrganizationRecord, "name" | "logo" | "metadata" | "allowedDomains">
>;

export interface OrganizationStore {
  /** Adds an organization. Returns null, writing nothing, when the slug is taken. */
  create(input: OrganizationCreate): Promise<OrganizationRecord | null>;
  get(input: { id: string }): Promise<OrganizationRecord | null>;
  getBySlug(input: { slug: string }): Promise<OrganizationRecord | null>;
  /** The organizations among `ids`; unknown ids are left out. Unordered. */
  listByIds(input: { ids: readonly string[] }): Promise<OrganizationRecord[]>;
  /** Applies the changes; the slug is not among them. Null when the organization is missing. */
  update(input: { id: string; changes: OrganizationChanges }): Promise<OrganizationRecord | null>;
}

export const ORGANIZATION_STORE = defineStore<OrganizationStore>("OrganizationStore");
