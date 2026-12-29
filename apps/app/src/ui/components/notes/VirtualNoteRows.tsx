import {
  useCallback, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'

type Props = {
  listRef: RefObject<HTMLUListElement | null>
  notes: NoteListItem[]
  activeNoteId: NoteId | null
  viewKey: string
  isSearchPending?: boolean
  renderRow: (note: NoteListItem, index: number) => ReactNode
}

const OVERSCAN = 8
const THRESHOLD = 100

// Fenwick tree of row heights, excluding grid gaps. Build once per result set.
// Point measurements, offsets and locating a pixel each take O(log n).
class RowOffsets {
  readonly indices = new Map<NoteId, number>()
  private readonly tree: Float64Array
  private readonly heights: Float64Array
  gap = 6
  padding = 0

  constructor(notes: NoteListItem[]) {
    this.tree = new Float64Array(notes.length + 1)
    this.heights = new Float64Array(notes.length)
    notes.forEach((note, index) => {
      this.indices.set(note.id, index)
      const extra = note.tags?.length || note.propertyMarkers?.length ||
        (note.propertyStatus && note.propertyStatus !== 'none')
      const estimate = 40 + (note.preview || note.isLocked ? 30 : 0) + (extra ? 24 : 0)
      this.heights[index] = estimate
      const i = index + 1
      this.tree[i] += estimate
      const parent = i + (i & -i)
      if (parent < this.tree.length) this.tree[parent] += this.tree[i]
    })
  }

  measure(index: number, height: number) {
    if (!height || this.heights[index] === height) return false
    const delta = height - this.heights[index]
    this.heights[index] = height
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta
    return true
  }

  top(index: number) {
    let pixels = this.padding + index * this.gap
    for (let i = index; i; i -= i & -i) pixels += this.tree[i]
    return pixels
  }

  at(pixel: number) {
    let index = 0
    let prefix = this.padding
    for (let step = 1 << Math.floor(Math.log2(this.tree.length)); step; step >>= 1) {
      const next = index + step
      if (next < this.heights.length && prefix + this.tree[next] + next * this.gap <= pixel) {
        prefix += this.tree[next]
        index = next
      }
    }
    return index
  }
}

type Anchor = { id: NoteId; delta: number; top: number; selected: NoteId | null }
type Jump = { id: NoteId; reverse: boolean }

function buttons(row: Element) {
  return Array.from(row.querySelectorAll<HTMLButtonElement>('button:not(:disabled):not([tabindex="-1"])'))
}

export function VirtualNoteRows({
  listRef, notes, activeNoteId, viewKey, isSearchPending, renderRow,
}: Props) {
  const layout = useMemo(() => new RowOffsets(notes), [notes])
  const virtual = notes.length > THRESHOLD
  const [range, setRange] = useState({ begin: 0, end: 24 })
  const [held, setHeld] = useState<NoteId[]>([])
  const [jump, setJump] = useState<Jump | null>(null)
  const observer = useRef<ResizeObserver | null>(null)
  const parent = useRef<HTMLUListElement | null>(null)
  const anchors = useRef(new Map<string, Anchor>())
  const previous = useRef<{ layout: RowOffsets; key: string; selected: NoteId | null } | null>(null)
  const correction = useRef<{ layout: RowOffsets; from: number; top: number; atEnd: boolean } | null>(null)

  const sync = useCallback((list: HTMLUListElement, top = list.scrollTop, force = false) => {
    if (!list.clientHeight || !notes.length) return
    const first = layout.at(top)
    if (!isSearchPending) {
      const cache = anchors.current
      cache.delete(viewKey)
      cache.set(viewKey, { id: notes[first].id, top, delta: top - layout.top(first), selected: activeNoteId })
      if (cache.size > 16) cache.delete(cache.keys().next().value!)
    }
    if (!virtual && !force) return
    const begin = Math.max(0, first - OVERSCAN)
    const end = Math.min(notes.length, layout.at(top + list.clientHeight) + OVERSCAN + 1)
    setRange(old => !force && old.begin === begin && old.end === end ? old : { begin, end })
  }, [activeNoteId, isSearchPending, layout, notes, viewKey, virtual])

  const observe = useCallback((row: HTMLLIElement | null) => {
    if (!row) return
    // Child layout effects can run before React assigns the outer ul ref.
    parent.current = row.parentElement as HTMLUListElement
    observer.current?.observe(row)
    return () => observer.current?.unobserve(row)
  }, [])

  useLayoutEffect(() => {
    const list = listRef.current ?? parent.current
    if (!list) return
    const scroll = () => sync(list)
    // Keep interactive rows alive even if the pointer or keyboard leaves the viewport.
    const hold = () => {
      const ids = new Set<NoteId>()
      for (const node of Array.from(list.querySelectorAll(':focus, [aria-expanded="true"], [data-dragging="true"]'))) {
        const id = node.closest<HTMLElement>('li[data-row-id]')?.dataset.rowId
        if (id) ids.add(id as NoteId)
      }
      setHeld(old => old.length === ids.size && old.every(id => ids.has(id)) ? old : Array.from(ids))
    }
    const mutations = new MutationObserver(hold)
    if (virtual) {
      mutations.observe(list, { subtree: true, attributeFilter: ['aria-expanded', 'data-dragging'] })
      list.addEventListener('focusin', hold)
      list.addEventListener('focusout', hold)
    }
    list.addEventListener('scroll', scroll, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      const resize = new ResizeObserver(entries => {
        if (!list.clientHeight) {
          // A hidden mobile tab has zero-sized rows. Restore its anchor on return.
          previous.current = null
          return
        }
        const from = list.scrollTop
        const pending = correction.current
        const top = pending?.layout === layout && pending.from === from ? pending.top : from
        const first = layout.at(top)
        const before = layout.top(first)
        const atEnd = top > 0 && top + list.clientHeight >= layout.top(notes.length) - layout.gap - 1
        let changed = false
        for (const { target, borderBoxSize } of entries) {
          if (target === list) {
            const style = getComputedStyle(list)
            const gap = parseFloat(style.rowGap) || 0
            const padding = parseFloat(style.paddingTop) || 0
            changed ||= gap !== layout.gap || padding !== layout.padding
            layout.gap = gap
            layout.padding = padding
          } else if (target.parentElement === list) {
            const index = Number((target as HTMLElement).dataset.rowIndex)
            const height = borderBoxSize?.[0]?.blockSize || target.getBoundingClientRect().height
            if (layout.measure(index, height)) changed = true
          }
        }
        const next = top === 0 ? 0 : Math.max(0, top + layout.top(first) - before)
        if (changed) correction.current = { layout, from, top: next, atEnd }
        // Don't replace a saved mobile position before the newly visible list restores it.
        if (previous.current) sync(list, next, changed)
        else setRange(old => ({ ...old }))
      })
      observer.current = resize
      resize.observe(list)
      list.querySelectorAll('li[data-row-index]').forEach(row => resize.observe(row))
    }
    return () => {
      observer.current?.disconnect()
      observer.current = null
      mutations.disconnect()
      list.removeEventListener('focusin', hold)
      list.removeEventListener('focusout', hold)
      list.removeEventListener('scroll', scroll)
    }
  }, [layout, listRef, notes.length, sync, virtual])

  useLayoutEffect(() => {
    const list = listRef.current ?? parent.current
    if (!list?.clientHeight) return
    // A wheel/drag event may already have superseded an asynchronous measurement.
    if (correction.current?.layout === layout && list.scrollTop === correction.current.from) {
      if (correction.current.atEnd) list.scrollTop = list.scrollHeight
      else if (correction.current.top !== list.scrollTop) list.scrollTop = correction.current.top
    }
    correction.current = null
    const last = previous.current
    const saved = anchors.current.get(viewKey)
    const reset = !last || last.key !== viewKey || last.layout !== layout
    const target = jump?.id ?? activeNoteId
    const index = target ? layout.indices.get(target) : undefined
    if (!isSearchPending && reset) {
      const first = saved && layout.indices.get(saved.id)
      list.scrollTop = first !== undefined ? layout.top(first) + saved!.delta : saved?.top ?? 0
    }
    const selectedBefore = last?.key === viewKey ? last.selected : saved?.selected
    if (index !== undefined && (jump || (!isSearchPending && selectedBefore !== activeNoteId))) {
      const top = layout.top(index)
      const bottom = layout.top(index + 1) - layout.gap
      if (jump || bottom <= list.scrollTop || top >= list.scrollTop + list.clientHeight) {
        if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
          list.scrollTop = Math.max(0, top - layout.padding)
        }
      }
      if (jump) {
        const row = list.querySelector('[data-row-index="' + index + '"]')
        if (row) buttons(row).at(jump.reverse ? -1 : 0)?.focus({ preventScroll: true })
      }
    }
    if (jump) setJump(null)
    if (!isSearchPending) previous.current = { layout, key: viewKey, selected: activeNoteId }
    sync(list)
  }, [activeNoteId, isSearchPending, jump, layout, listRef, range, sync, viewKey])

  function navigate(event: KeyboardEvent<HTMLLIElement>, index: number) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return
    let next: number
    if (event.key === 'Tab') {
      // Let the browser handle controls within a row, adjacent mounted rows and list exits.
      if (buttons(event.currentTarget).at(event.shiftKey ? 0 : -1) !== event.target) return
      next = index + (event.shiftKey ? -1 : 1)
      const sibling = event.shiftKey ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling
      if (!sibling?.hasAttribute('data-virtual-gap')) return
    } else if (event.key === 'Home' || event.key === 'End') {
      if ((event.target as HTMLElement).closest('[role="menu"]')) return
      next = event.key === 'Home' ? 0 : notes.length - 1
    } else return
    if (!notes[next]) return
    event.preventDefault()
    setJump({ id: notes[next].id, reverse: event.key === 'Tab' && event.shiftKey })
  }

  const positions = new Set<number>()
  const begin = virtual ? range.begin : 0
  const end = virtual ? Math.min(range.end, notes.length) : notes.length
  for (let i = begin; i < end; i++) positions.add(i)
  if (virtual && notes.length) {
    // The two edge rows also give native Tab an entry point from either side.
    positions.add(0)
    positions.add(notes.length - 1)
    for (const id of [...held, activeNoteId, jump?.id]) {
      const index = id ? layout.indices.get(id) : undefined
      if (index !== undefined) positions.add(index)
    }
  }

  const children: ReactNode[] = []
  let cursor = 0
  for (const index of Array.from(positions).sort((a, b) => a - b)) {
    if (index > cursor) {
      // The grid supplies a gap on each side of this spacer.
      const height = layout.top(index) - layout.top(cursor) - layout.gap
      children.push(<li key={'gap-' + index} aria-hidden="true" data-virtual-gap="" style={{ height }} />)
    }
    const note = notes[index]
    children.push(
      <li key={'row-' + note.id} ref={observe} data-row-index={index} data-row-id={note.id}
        aria-posinset={index + 1} aria-setsize={notes.length} onKeyDown={event => navigate(event, index)}
        style={{ '--sn-note-index': index } as CSSProperties}>
        {renderRow(note, index)}
      </li>,
    )
    cursor = index + 1
  }
  return <>{children}</>
}
