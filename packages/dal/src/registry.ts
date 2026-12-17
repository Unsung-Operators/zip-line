import type { BackendHandles, Dal, DbBackend, Locks, StoreFactories, StoreToken } from "./types.js";

const registered = new Map<string, StoreFactories<unknown>>();

/**
 * Registers a store's implementations. Each area's module calls this once, so a new area plugs
 * in as a new file instead of an edit to a shared one.
 */
export function registerStore<S>(token: StoreToken<S>, factories: StoreFactories<S>): void {
  if (registered.has(token.name)) throw new Error(`Store ${token.name} is already registered`);
  registered.set(token.name, factories as StoreFactories<unknown>);
}

export function createDalFromParts(backend: DbBackend, locks: Locks, handles: BackendHandles): Dal {
  const cache = new Map<string, unknown>();
  return {
    backend,
    locks,
    store<S>(token: StoreToken<S>): S {
      if (cache.has(token.name)) return cache.get(token.name) as S;
      const factories = registered.get(token.name) as StoreFactories<S> | undefined;
      if (!factories) throw new Error(`No store registered as ${token.name}`);
      const factory = factories[backend];
      if (!factory) throw new Error(`Store ${token.name} has no ${backend} implementation yet`);
      const store = factory(handles);
      cache.set(token.name, store);
      return store;
    },
  };
}
