import { randomBytes } from "node:crypto";

let lastMs = 0;
let sequence = 0;

/** Sortable id: wall-clock milliseconds, then a per-process counter, then random bytes. */
export function newEventId(now: number = Date.now()): string {
  if (now === lastMs) sequence += 1;
  else {
    lastMs = now;
    sequence = 0;
  }
  const time = now.toString(36).padStart(9, "0");
  return `${time}-${sequence.toString(36).padStart(4, "0")}-${randomBytes(3).toString("hex")}`;
}
