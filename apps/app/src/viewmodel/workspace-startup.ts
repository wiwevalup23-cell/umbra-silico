import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { NoteId } from '@/shared/contracts'
import type { ActiveNoteViewModel } from './active-note-view-model'
import { useAppUiStore } from './app-ui-store'
import { StartupSelectionContext } from './repository-context'
import { useNoteRepository } from './repository-hooks'

function afterFrame(finish: () => void) {
  if (typeof requestAnimationFrame === 'undefined') {
    const timer = setTimeout(finish, 0)
    return () => clearTimeout(timer)
  }
  const frame = requestAnimationFrame(finish)
  return () => cancelAnimationFrame(frame)
}

/** Keep the shell interactive while obtaining an optional indexed startup hint.
 * undefined awaits a candidate, an id awaits the document, null ends startup. */
export function useWorkspaceStartup(
  { activeNoteId, isLoading, note, setActiveNote }: ActiveNoteViewModel,
  eligible: boolean,
) {
  const repository = useNoteRepository()
  const selection = useContext(StartupSelectionContext)
  const [candidate, setCandidate] = useState<NoteId | null | undefined>(
    () => activeNoteId ?? (eligible && (selection || repository.firstVisibleNoteId) ? undefined : null),
  )
  const [released, setReleased] = useState(false)
  const searchStarted = useRef(false)
  const cancelHintForSearch = useCallback(() => {
    // The promise can resolve in the same turn as the input event, before
    // React has committed the query or cleaned up the probing effect.
    searchStarted.current = true
    setCandidate(current => current === undefined ? null : current)
  }, [])
  const onSurfaceReady = useCallback(() => afterFrame(() => setCandidate(null)), [])
  const probing = eligible && candidate === undefined && !activeNoteId
  const opening = eligible && candidate != null && candidate === activeNoteId
  // An external store selection can commit before the matching React state.
  // Do not start and immediately dispose a full query in that intermediate render.
  const waiting = (eligible && candidate === undefined) || opening
  const loadingSurface = opening && !isLoading && !!note && !note.deletedAt
  const phase = !waiting || released ? null : probing ? 'index' : loadingSurface ? 'surface' : 'document'

  // An IndexedDB cursor can span several event-loop turns during cold boot.
  // Bound it separately from the document so a late hint does not spend
  // the whole head start before the first document request is issued.
  useEffect(() => {
    if (!phase) return
    // A delayed chunk also needs a bounded fallback. Only one timer runs,
    // and a ready surface releases the list on its first frame.
    const timer = window.setTimeout(() => setReleased(true), phase === 'index' ? 1200 : 300)
    return () => window.clearTimeout(timer)
  }, [phase])

  useEffect(() => {
    if (!probing || released) return
    const hint = selection ?? repository.firstVisibleNoteId?.()
    if (!hint) return
    let cancelled = false
    void hint.catch(() => null).then(first => {
      if (cancelled || searchStarted.current) return
      const ui = useAppUiStore.getState()
      if (ui.activeNoteId || ui.activeFolderId !== undefined) return
      setCandidate(first)
      if (first) setActiveNote(first)
    })
    return () => { cancelled = true }
  }, [probing, released, repository, selection, setActiveNote])

  useEffect(() => {
    // A valid opening note finishes from inside Suspense. Otherwise leave
    // startup on cancellation, timeout or a deleted/missing candidate.
    if (candidate === null || (probing && !released) || (opening && (isLoading || loadingSurface))) return
    return afterFrame(() => {
      setCandidate(null)
      if (opening && (!note || note.deletedAt) && useAppUiStore.getState().activeNoteId === candidate) {
        setActiveNote(null)
      }
    })
  }, [candidate, probing, released, opening, loadingSurface, isLoading, note, setActiveNote])

  return { deferList: waiting && !released, opening, onSurfaceReady, cancelHintForSearch }
}
