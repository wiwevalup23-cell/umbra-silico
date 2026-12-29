import { useEffect, useState } from 'react'
import type { NoteId } from '@/shared/contracts'
import type { ActiveNoteViewModel } from './active-note-view-model'
import { useAppUiStore } from './app-ui-store'
import { useNoteRepository } from './repository-hooks'

/** Keep the shell interactive while obtaining an optional indexed startup hint.
 * undefined awaits a candidate, an id awaits the document, null ends startup. */
export function useWorkspaceStartup(
  { activeNoteId, isLoading, note, setActiveNote }: ActiveNoteViewModel,
  eligible: boolean,
) {
  const repository = useNoteRepository()
  const [candidate, setCandidate] = useState<NoteId | null | undefined>(
    () => activeNoteId ?? (eligible && repository.firstVisibleNoteId ? undefined : null),
  )
  const [released, setReleased] = useState(false)
  const probing = eligible && candidate === undefined && !activeNoteId
  const opening = eligible && candidate != null && candidate === activeNoteId
  const waiting = probing || opening

  // The index and the document share one deadline. Even a stalled read
  // must leave the library available for a different selection.
  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setReleased(true), 300)
    return () => window.clearTimeout(timer)
  }, [waiting])

  useEffect(() => {
    if (!probing || released || !repository.firstVisibleNoteId) return
    let cancelled = false
    void repository.firstVisibleNoteId().catch(() => null).then(first => {
      if (cancelled) return
      const ui = useAppUiStore.getState()
      if (ui.activeNoteId || ui.activeFolderId !== undefined) return
      setCandidate(first)
      if (first) setActiveNote(first)
    })
    return () => { cancelled = true }
  }, [probing, released, repository, setActiveNote])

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
