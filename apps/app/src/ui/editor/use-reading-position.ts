import { useLayoutEffect, type RefObject } from 'react'
import type { NoteId } from '@/shared/contracts'

/** Workspace-local scroll offsets. Only numbers and IDs survive an editor switch. */
export function useReadingPosition(
  id: NoteId,
  positions: Map<NoteId, number> | undefined,
  deskRef: RefObject<HTMLElement | null> | undefined,
  paperRef: RefObject<HTMLElement | null>,
  narrow: boolean,
  ready = true,
  pageFrameRef?: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const paper = paperRef.current
    const port = narrow ? paper : deskRef?.current
    if (!ready || !port || !paper || !positions) return
    const target = positions.get(id) ?? 0
    let waiting = target > 0
    let resize: ResizeObserver | undefined
    const intent = ['wheel', 'touchstart', 'pointerdown', 'keydown']
    const stop = () => {
      waiting = false
      resize?.disconnect()
      for (const name of intent) port.removeEventListener(name, stop)
    }
    const restore = () => {
      if (waiting && port.clientHeight > 0) {
        port.scrollTop = target
        if (Math.abs(port.scrollTop - target) <= 1) stop()
      }
    }
    const record = () => {
      if (waiting || !port.clientHeight) return
      positions.delete(id)
      if (port.scrollTop > 0) positions.set(id, port.scrollTop)
      if (positions.size > 64) positions.delete(positions.keys().next().value!)
    }
    // An initially hidden mobile tab or a late image can have no scroll range.
    // Give up immediately on user input, and never steal a later navigation.
    if (waiting) {
      restore()
      if (waiting && typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(restore)
        resize.observe(port)
        resize.observe(pageFrameRef?.current ?? paper)
      }
      if (waiting) for (const name of intent) port.addEventListener(name, stop, { passive: true })
    } else port.scrollTop = 0
    const deadline = waiting ? window.setTimeout(stop, 1500) : undefined
    port.addEventListener('scroll', record, { passive: true })
    return () => {
      window.clearTimeout(deadline)
      port.removeEventListener('scroll', record)
      stop()
    }
  }, [id, positions, deskRef, paperRef, narrow, ready, pageFrameRef])
}
