import { useCallback, useEffect, useState } from 'react'
import type { SyncStatusSnapshot } from '@/shared/contracts/sync'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { useSyncEngine } from '@/viewmodel/sync-engine-hooks'

export type SyncViewModelState = {
  /**
   * False while the app runs purely local (no sync engine configured).
   * Pending-operation counts are only meaningful when a remote will
   * eventually drain the outbox.
   */
  hasRemote: boolean
  pendingOperations: number
  refreshPendingOperations(): Promise<void>
  setSyncBadge(status: SyncStatusSnapshot['status']): void
  status: SyncStatusSnapshot['status']
}

export function useSyncViewModel(): SyncViewModelState {
  const syncEngine = useSyncEngine()
  const status = useAppUiStore((state) => state.syncBadge)
  const setSyncBadge = useAppUiStore((state) => state.setSyncBadge)
  const [pendingOperations, setPendingOperations] = useState(0)
  const refreshPendingOperations = useCallback(async () => {
    if (syncEngine) {
      syncEngine.requestSync('manual')
      const snapshot = syncEngine.getStatus()
      setPendingOperations(snapshot.pendingOperations)
      setSyncBadge(snapshot.status)
    }
  }, [setSyncBadge, syncEngine])

  useEffect(() => {
    if (!syncEngine) return
    const update = (snapshot: SyncStatusSnapshot) => {
      setPendingOperations(snapshot.pendingOperations)
      setSyncBadge(snapshot.status)
    }
    update(syncEngine.getStatus())
    return syncEngine.subscribe(update)
  }, [setSyncBadge, syncEngine])

  return {
    hasRemote: syncEngine !== null,
    pendingOperations: syncEngine ? pendingOperations : 0,
    refreshPendingOperations,
    setSyncBadge,
    status,
  }
}
