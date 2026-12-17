import type { Dal, SubThreadStore, ThreadHistoryStore, ThreadUnreadStore } from "@rakazo/dal";
import {
  createPostgresSubThreadStore,
  createPostgresThreadHistoryStore,
  createPostgresThreadUnreadStore,
  SUB_THREAD_STORE,
  THREAD_HISTORY_STORE,
  THREAD_UNREAD_STORE,
} from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

type Deps = { prisma: PrismaClient; dal?: Dal };

/** Sub-threads on the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function subThreadStore(deps: Deps): SubThreadStore {
  return deps.dal ? deps.dal.store(SUB_THREAD_STORE) : createPostgresSubThreadStore(deps.prisma);
}

/** Chat history reads on the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function threadHistory(deps: Deps): ThreadHistoryStore {
  return deps.dal
    ? deps.dal.store(THREAD_HISTORY_STORE)
    : createPostgresThreadHistoryStore(deps.prisma);
}

/** Unread marking on the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function threadUnread(deps: Deps): ThreadUnreadStore {
  return deps.dal
    ? deps.dal.store(THREAD_UNREAD_STORE)
    : createPostgresThreadUnreadStore(deps.prisma);
}
