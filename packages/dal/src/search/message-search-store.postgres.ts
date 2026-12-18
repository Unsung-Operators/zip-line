import type { Db } from "@rakazo/db";
import { searchThreadPage } from "@rakazo/db";
import type { MessageSearchStore } from "./message-search-store.js";

/** Today's behaviour behind the interface: visibility, full-text or blind-index candidates in SQL. */
export function createPostgresMessageSearchStore(prisma: Db): MessageSearchStore {
  return {
    async searchThreadPage(scope, page) {
      return { rows: await searchThreadPage(prisma, scope, page) };
    },
  };
}
