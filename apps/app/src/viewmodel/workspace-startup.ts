import { useContext, useEffect, useState } from 'react'
import type { NoteId } from '@/shared/contracts'
import type { ActiveNoteViewModel } from './active-note-view-model'
import { useAppUiStore } from './app-ui-store'
import { StartupSelectionContext } from './repository-context'
import { useNoteRepository } from './repository-hooks'

/** Keep the shell interactive while obtaining an optional indexed startup hint.
 * undefined awaits a candidate, an id awaits the document, null ends startup. */
export function useWorkspaceStartup(
  { activeNoteId, isLoading, note, setActiveNote }: ActiveNoteViewModel,
  eligible: boolean,
) {
  const repository = useNoteRepository()
  const selection = useContext(StartupSelectionContext)
  const [candidate, setCandidate] = useState<NoteId | null | undefined>(
    () => activeNoteId ?? (eligible && repository.firstVisibleNoteId ? undefined : null),
  )
  const [released, setReleased] = useState(false)
  const probing = eligible && candidate === undefined && !activeNoteId
  const opening = eligible && candidate != null && candidate === activeNoteId
  // An external store selection can commit before the matching React state.
  // Do not start and immediately dispose a full query in that intermediate render.
  const waiting = (eligible && candidate === undefined) || opening

  // An IndexedDB cursor can span several event-loop turns during cold boot.
  // Bound it separately from the document so a late hint does not spend
  // the whole head start before the first document request is issued.
  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setReleased(true), probing ? 1200 : 300)
    return () => window.clearTimeout(timer)
  }, [waiting, probing])

  useEffect(() => {
    if (!probing || released || !repository.firstVisibleNoteId) return
    let cancelled = false
    void (selection ?? repository.firstVisibleNoteId()).catch(() => null).then(first => {
      if (cancelled) return
      const ui = useAppUiStore.getState()
      if (ui.activeNoteId || ui.activeFolderId !== undefined) return
      setCandidate(first)
      if (first) setActiveNote(first)
    })
    return () => { cancelled = true }
  }, [probing, released, repository, selection, setActiveNote])

  useEffect(() => {
    if (candidate === null || (probing && !released) || (opening && isLoading)) return
    const finish = () => {
      setCandidate(null)
      if (opening && (!note || note.deletedAt) && useAppUiStore.getState().activeNoteId === candidate) {
        setActiveNote(null)
      }
    }
    // Give the document one frame to mount before constructing the full projection.
    if (typeof requestAnimationFrame === 'undefined') {
      const timer = setTimeout(finish, 0)
      return () => clearTimeout(timer)
    }
    const frame = requestAnimationFrame(finish)
    return () => cancelAnimationFrame(frame)
  }, [candidate, probing, released, opening, isLoading, note, setActiveNote])

  return { deferList: waiting && !released, opening }
}
