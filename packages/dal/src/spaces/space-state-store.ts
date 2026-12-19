import { defineStore } from "../types.js";

/**
 * What the platform needs to know about a Space as a whole, apart from its members: for now
 * whether an operator has paused it (nothing in a paused Space runs). The routine scan asks it
 * in batches, so a backend that cannot join routines to Spaces can still leave paused ones out.
 */
export interface SpaceStateStore {
  /** Which of `spaceIds` are paused. Unknown Spaces are not paused. */
  pausedSpaces(spaceIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** Pauses or resumes a Space. Pausing an already paused Space keeps its original pause time. */
  setPaused(spaceId: string, paused: boolean): Promise<void>;
}

export const SPACE_STATE_STORE = defineStore<SpaceStateStore>("SpaceStateStore");
