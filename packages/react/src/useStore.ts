import type { Store } from "@semantic-interceptor/state";
import { createContext, createElement, type ReactNode, useContext, useSyncExternalStore } from "react";

const StoreContext = createContext<Store<unknown> | null>(null);

/** Provide a store to `useStore` below this point in the tree. */
export function StoreProvider<S>(props: { store: Store<S>; children?: ReactNode }): ReactNode {
  return createElement(StoreContext.Provider, { value: props.store as Store<unknown> }, props.children);
}

/**
 * Read a slice of the nearest provided store. Re-renders only when a flush changes the selected
 * value. Selectors should return stable values (a field, not a new object), as with any
 * useSyncExternalStore selector.
 */
export function useStore<S, T>(selector: (state: S) => T): T {
  const store = useContext(StoreContext) as Store<S> | null;
  if (!store) throw new Error("useStore must be used inside <StoreProvider>");
  return useStoreFrom(store, selector);
}

/** Read a slice of a given store, without a provider. */
export function useStoreFrom<S, T>(store: Store<S>, selector: (state: S) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}
