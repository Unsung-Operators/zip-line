import type { BusAttributes, BusFilter } from "./types";

export function matchesFilter(filter: BusFilter | undefined, attributes: BusAttributes): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([key, allowed]) => {
    const value = attributes[key];
    return value !== undefined && allowed.includes(value);
  });
}
