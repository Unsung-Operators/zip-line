import type { Db } from "@rakazo/db";
import {
  closeSubThread,
  closeSubThreadForWork,
  createSubThread,
  getSubThread,
  listOpenSubThreadsForActor,
  listSubThreads,
  openSubThreadForWork,
  renameSubThread,
  reopenSubThread,
} from "@rakazo/db";
import type { SubThreadStore } from "./sub-thread-store.js";

/** Today's behaviour behind the interface: sub-threads are `threads` rows with a parent. */
export function createPostgresSubThreadStore(prisma: Db): SubThreadStore {
  return {
    create: (actor, input) => createSubThread(prisma, actor, input),
    get: (actor, id) => getSubThread(prisma, actor, id),
    list: (actor, input) => listSubThreads(prisma, actor, input),
    listOpen: (actor) => listOpenSubThreadsForActor(prisma, actor),
    rename: (actor, id, title) => renameSubThread(prisma, actor, id, title),
    close: (actor, id) => closeSubThread(prisma, actor, id),
    reopen: (actor, id) => reopenSubThread(prisma, actor, id),
    openForWork: (input) => openSubThreadForWork(prisma, input),
    closeForWork: (input) => closeSubThreadForWork(prisma, input),
  };
}
