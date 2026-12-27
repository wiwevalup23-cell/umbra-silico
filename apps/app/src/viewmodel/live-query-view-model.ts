import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type DependencyList,
} from 'react'
import type { LiveQuery } from '@/repository/contracts'

export function createStaticLiveQuery<TValue>(value: TValue): LiveQuery<TValue> {
  return {
    dispose: () => undefined,
    getSnapshot: () => value,
    retain: () => undefined,
    subscribe: () => () => undefined,
  }
}

// Rendering is speculative. Only an effect or a committed subscriber may
// acquire a repository registration. Reads during render use the same empty
// snapshot until that happens. Both snapshot and loading share one owner.
function deferredQuery<T>(create: () => LiveQuery<T>, initial: T): LiveQuery<T> {
  let current: LiveQuery<T> | undefined
  const acquire = () => (current ??= create())
  return {
    getSnapshot: () => current ? current.getSnapshot() : initial,
    getIsLoading: () => current ? current.getIsLoading?.() ?? false : true,
    subscribe: (listener) => acquire().subscribe(listener),
    retain: () => acquire().retain(),
    dispose: () => current?.dispose(),
  }
}

export function useOwnedLiveQuery<T>(
  create: () => LiveQuery<T[]>,
  dependencies: DependencyList,
): LiveQuery<T[]>
export function useOwnedLiveQuery<T>(
  create: () => LiveQuery<T>,
  dependencies: DependencyList,
  initial: T,
): LiveQuery<T>
export function useOwnedLiveQuery<T>(
  create: () => LiveQuery<T>,
  dependencies: DependencyList,
  initial?: T,
) {
  // The dependency array belongs to the caller's `create`, so it is checked at
  // the call sites (see react/exhaustive-deps additionalHooks) rather than
  // here, where the pass-through is opaque to the rule by construction.
  // oxlint-disable-next-line react/exhaustive-deps
  const factory = useCallback(create, dependencies)
  const query = useMemo(
    () => deferredQuery<T | never[]>(factory, initial === undefined ? [] : initial),
    [factory, initial],
  )

  useEffect(() => {
    // React may tear an effect down and mount it again with the same memoized
    // value — StrictMode does exactly that. Retaining on mount brings a query
    // released by the previous teardown back into service instead of leaving
    // the component bound to a dead one.
    query.retain()

    return () => query.dispose()
  }, [query])

  return query
}

export function useLiveQueryLoading<TValue>(query: LiveQuery<TValue>): boolean {
  const subscribe = useCallback((listener: () => void) => query.subscribe(listener), [query])
  const getSnapshot = useCallback(() => query.getIsLoading?.() ?? false, [query])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useLiveQuery<TValue>(query: LiveQuery<TValue>): TValue {
  const subscribe = useCallback(
    (listener: () => void) => query.subscribe(listener),
    [query],
  )
  const getSnapshot = useCallback(() => query.getSnapshot(), [query])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
