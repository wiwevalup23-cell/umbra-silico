import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { noteIdSchema, type NoteListItem } from '@/shared/contracts/note'
import { VirtualNoteRows } from '@/ui/components/notes/VirtualNoteRows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const notes: NoteListItem[] = Array.from({ length: 10_000 }, (_, i) => ({
  id: noteIdSchema.parse('id_' + i), title: 'Title ' + i, preview: '',
  parentFolderId: null, isLocked: false, syncStatus: 'synced', updatedAt: '2020-01-02T12:00:00Z',
}))

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup() {
  let viewport = 300
  const viewportReads = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => viewport)
  const disconnect = vi.fn()
  const observed = new Set<Element>()
  let notify: (entries: ResizeObserverEntry[]) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof notify) { notify = callback }
    observe(node: Element) { observed.add(node) }
    unobserve(node: Element) { observed.delete(node) }
    disconnect() { disconnect(); observed.clear() }
  })
  function resize(node: Element, height: number, userScroll?: number) {
    expect(observed.has(node)).toBe(true)
    act(() => {
      notify([{
        target: node, borderBoxSize: [{ blockSize: height, inlineSize: 250 }],
        contentRect: node.getBoundingClientRect(), devicePixelContentBoxSize: [], contentBoxSize: [],
      }])
      if (userScroll !== undefined) {
        list.scrollTop = userScroll
        list.dispatchEvent(new Event('scroll'))
      }
    })
  }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const listRef = createRef<HTMLUListElement>()
  const renderRow = vi.fn((note: NoteListItem, _index: number, active: boolean) => (
    <div data-dragging="false">
      <button className="sn-note-card" aria-pressed={active}>{note.title}</button>
      <button aria-expanded="false">Actions</button>
    </div>
  ))
  function render(rows = notes, active = notes[0], viewKey = 'all', pending = false) {
    act(() => root.render(
      <ul className="sn-note-list" ref={listRef} style={{ rowGap: '6px' }}>
        <VirtualNoteRows listRef={listRef} notes={rows} activeNoteId={active.id}
          viewKey={viewKey} isSearchPending={pending} renderRow={renderRow} />
      </ul>,
    ))
  }
  render()
  const list = listRef.current!
  function scroll(top: number) {
    act(() => {
      list.scrollTop = top
      list.dispatchEvent(new Event('scroll'))
    })
  }
  const row = (index: number) => list.querySelector<HTMLLIElement>('[data-row-index="' + index + '"]')!
  const button = (index: number, last = false) => row(index).querySelectorAll('button')[last ? 1 : 0]
  function key(target: HTMLElement, key: string, shiftKey = false) {
    const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    act(() => { target.focus(); target.dispatchEvent(event) })
    return event.defaultPrevented
  }
  function show(height: number) {
    viewport = height
    resize(list, height)
  }
  return { render, renderRow, list, scroll, resize, row, button, key, show, observed, disconnect, viewportReads }
}

it('bounds the 10k DOM and preserves the first visible pixel when rows above it grow', () => {
  const { list, renderRow, scroll, resize, row, observed } = setup()
  expect(list.childElementCount).toBeLessThan(50)
  renderRow.mockClear()
  scroll(46 * 5000 + 7)
  expect(renderRow.mock.calls.length).toBeLessThan(100)
  expect(row(5000).getAttribute('aria-posinset')).toBe('5001')
  expect(row(5000).getAttribute('aria-setsize')).toBe('10000')
  expect(row(100)).toBeNull()
  expect(list.querySelector('[data-virtual-gap]')?.getAttribute('aria-hidden')).toBe('true')
  expect(observed.size).toBeLessThan(50)
  resize(row(4998), 93)
  expect(list.scrollTop).toBe(46 * 5000 + 7 + 53)
  resize(row(5001), 79)
  expect(list.scrollTop).toBe(46 * 5000 + 7 + 53)
  const total = Array.from(list.querySelectorAll<HTMLElement>('[data-virtual-gap]'))
    .reduce((sum, node) => sum + parseFloat(node.style.height), 0)
  const mounted = list.querySelectorAll('[data-row-index]').length
  expect(total + mounted * 40 + 53 + 39 + (list.childElementCount - 1) * 6).toBe(10_000 * 46 - 6 + 53 + 39)
})

it('does not overwrite a newer scroll position with a pending resize correction', () => {
  const { list, scroll, resize, row } = setup()
  scroll(46 * 1000)
  resize(row(995), 100, 46 * 4000)
  expect(list.scrollTop).toBe(46 * 4000)
  expect(row(4000)).toBeTruthy()
})

it('keeps selection, focus, open actions and a drag source alive only while needed', async () => {
  const { render, scroll, row, button } = setup()
  render(notes, notes[2])
  const focus = button(3)
  const menu = button(4, true)
  const drag = row(5).firstElementChild!
  await act(async () => {
    focus.focus()
    menu.setAttribute('aria-expanded', 'true')
    drag.setAttribute('data-dragging', 'true')
  })
  scroll(46 * 4000)
  expect(document.activeElement).toBe(focus)
  expect(button(4, true)).toBe(menu)
  expect(row(5).firstElementChild).toBe(drag)
  expect(row(2)).toBeTruthy()
  await act(async () => {
    button(4000).focus()
    menu.setAttribute('aria-expanded', 'false')
    drag.setAttribute('data-dragging', 'false')
  })
  expect(row(2)).toBeTruthy()
  for (const index of [3, 4, 5]) expect(row(index)).toBeNull()
})

it('bridges virtual gaps with Tab and Shift+Tab and reaches both ends without trapping focus', () => {
  const { scroll, button, key } = setup()
  scroll(46 * 5000)
  expect(key(button(0), 'Tab')).toBe(false)
  expect(key(button(0, true), 'Tab')).toBe(true)
  expect(document.activeElement).toBe(button(1))
  scroll(46 * 5000)
  expect(key(button(9999), 'Tab', true)).toBe(true)
  expect(document.activeElement).toBe(button(9998, true))
  expect(key(button(9998, true), 'Home')).toBe(true)
  expect(document.activeElement).toBe(button(0))
  expect(key(button(0), 'Tab', true)).toBe(false)
  expect(key(button(0), 'End')).toBe(true)
  expect(document.activeElement).toBe(button(9999))
  expect(key(button(9999, true), 'Tab')).toBe(false)
})

it('restores the same note after a reorder, pending search and clearing the filter', () => {
  const { list, render, scroll, row } = setup()
  const moved = [notes.at(-1)!, ...notes.slice(0, -1)]
  scroll(46 * 3000 + 15)
  const initial = row(3000)
  render(moved)
  expect(list.scrollTop).toBe(46 * 3001 + 15)
  expect(row(3001)).toBe(initial)
  render(moved, notes[0], 'query', true)
  render([notes[7]], notes[0], 'query')
  expect(list.scrollTop).toBe(0)
  expect(list.childElementCount).toBe(1)
  render(moved)
  expect(list.scrollTop).toBe(46 * 3001 + 15)
  expect(row(3001).dataset.rowId).toBe(notes[3000].id)
})

it('reveals an external selection after leaving search or returning from a hidden mobile tab', () => {
  const { list, render, scroll, show, row } = setup()
  scroll(46 * 500)
  render([notes[1]], notes[0], 'query')
  render([notes[1]], notes[8000], 'query')
  render(notes, notes[8000])
  expect(list.scrollTop).toBe(46 * 8000)
  expect(row(7999)).toBeTruthy()
  show(0)
  render(notes, notes[2500])
  show(480)
  expect(list.scrollTop).toBe(46 * 2500)
  expect(row(2499)).toBeTruthy()
})

it('leaves the buffered window alone on small scrolls and only mounts incoming rows on refill', () => {
  const { list, scroll, row, renderRow, viewportReads } = setup()
  scroll(46 * 5000)
  const initial = row(5001)
  const mounted = new Set(Array.from(list.querySelectorAll('[data-row-id]'), node => node.getAttribute('data-row-id')))
  renderRow.mockClear()
  viewportReads.mockClear()
  for (let step = 1; step <= 3; step++) scroll(46 * (5000 + step))
  expect(renderRow).not.toHaveBeenCalled()
  expect(viewportReads).not.toHaveBeenCalled()
  scroll(46 * 5006)
  expect(renderRow.mock.calls.length).toBeGreaterThan(0)
  expect(renderRow.mock.calls.every(([note]) => !mounted.has(note.id))).toBe(true)
  expect(row(5001)).toBe(initial)
  expect(row(5012)).toBeTruthy()
})

it('keeps row observations and unrelated row contents stable across selection and resize', () => {
  const { render, renderRow, resize, row, button, disconnect } = setup()
  renderRow.mockClear()
  render(notes, notes[2])
  expect(button(2).getAttribute('aria-pressed')).toBe('true')
  expect(renderRow.mock.calls.map(([note]) => note.id)).toEqual([notes[0].id, notes[2].id])
  expect(disconnect).not.toHaveBeenCalled()
  renderRow.mockClear()
  resize(row(3), 65)
  expect(renderRow).not.toHaveBeenCalled()
})

it('recalculates spacers and the anchor when the responsive grid gap changes', () => {
  const { list, scroll, show } = setup()
  scroll(46 * 500 + 7)
  list.style.rowGap = '10px'
  show(300)
  expect(list.scrollTop).toBe(50 * 500 + 7)
  const spacers = Array.from(list.querySelectorAll<HTMLElement>('[data-virtual-gap]'))
  const mounted = list.querySelectorAll('[data-row-index]').length
  const total = spacers.reduce((sum, node) => sum + parseFloat(node.style.height), 0)
  expect(total + mounted * 40 + (list.childElementCount - 1) * 10).toBe(10_000 * 50 - 10)
})

it('restores normal card shadows after a scroll burst and cancels the timeout on leaving the long list', () => {
  vi.useFakeTimers()
  const { list, scroll, render } = setup()
  expect(list.hasAttribute('data-scrolling')).toBe(false)
  scroll(90)
  vi.advanceTimersByTime(150)
  scroll(180)
  vi.advanceTimersByTime(100)
  expect(list.hasAttribute('data-scrolling')).toBe(true)
  vi.advanceTimersByTime(110)
  expect(list.hasAttribute('data-scrolling')).toBe(false)
  scroll(270)
  render(notes.slice(0, 10))
  expect(list.hasAttribute('data-scrolling')).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
