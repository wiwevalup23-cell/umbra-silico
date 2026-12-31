import { act, createRef, memo } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { folderIdSchema, type FolderId } from '@/shared/contracts/folder'
import { createTranslator } from '@/shared/i18n'
import { NoteList } from '@/ui/components/notes/NoteList'
import { TranslationContext } from '@/ui/i18n/translation-context'
import { noteIdSchema, type NoteListItem } from '@/shared/contracts/note'
import { VirtualNoteRows } from '@/ui/components/notes/VirtualNoteRows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// Exercise the same memoization boundary as NoteList, including live listeners.
const MemoRows = memo(VirtualNoteRows)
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
  function resize(node: Element, height: number, userScroll?: number, inlineSize = 250) {
    expect(observed.has(node)).toBe(true)
    act(() => {
      notify([{
        target: node, borderBoxSize: [{ blockSize: height, inlineSize }],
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
        <MemoRows listRef={listRef} notes={rows} activeNoteId={active.id}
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

it('N3 keeps measured rows, observers and the active scroll burst through a background list refresh', () => {
  vi.useFakeTimers()
  const { list, row, resize, scroll, render, disconnect } = setup()
  resize(list, 300)
  resize(row(5), 95)
  const top = 46 * 4000 + 55 + 7
  scroll(top)
  expect(row(5)).toBeNull()
  const mutations = vi.spyOn(MutationObserver.prototype, 'disconnect')
  const removed = vi.spyOn(list, 'removeEventListener')
  const refreshed = notes.map((note, i) => i === 4001 ? { ...note, title: 'Autosave' } : { ...note })
  render(refreshed)
  expect.soft(list.scrollTop).toBe(top)
  expect.soft(list.hasAttribute('data-scrolling')).toBe(true)
  expect.soft(disconnect).not.toHaveBeenCalled()
  expect.soft(mutations).not.toHaveBeenCalled()
  expect.soft(removed).not.toHaveBeenCalled()
  // The same observer and listener must now update the latest offsets.
  resize(row(3998), 60)
  expect(list.scrollTop).toBe(top + 20)
  scroll(top + 46 * 100 + 20)
  expect(row(4100)).toBeTruthy()
  vi.advanceTimersByTime(210)
  expect(list.hasAttribute('data-scrolling')).toBe(false)
})

it('N3 associates measurements with note IDs across reordering and invalidates a changed card', () => {
  const { list, row, resize, scroll, render } = setup()
  resize(row(5), 95)
  resize(row(7), 65)
  scroll(46 * 5000 + 55 + 25 + 7)
  const moved = [...notes.slice(0, 5), ...notes.slice(6), notes[5]]
  render(moved)
  expect(list.scrollTop).toBe(46 * 4999 + 25 + 7)
  const edited = moved.slice()
  edited[6] = { ...notes[7], preview: 'A new second line' }
  render(edited)
  expect(list.scrollTop).toBe(46 * 4999 + 30 + 7)
})

it('N3 drops stale offscreen measurements on width and typography changes without losing the anchor', () => {
  const { list, row, resize, scroll } = setup()
  resize(list, 300)
  resize(row(5), 95)
  scroll(46 * 4000 + 55 + 7)
  resize(list, 300, undefined, 316)
  expect(list.scrollTop).toBe(46 * 4000 + 7)
  resize(row(3997), 100)
  scroll(46 * 5000 + 60 + 7)
  list.style.fontSize = '18px'
  resize(list, 300, undefined, 316)
  expect(list.scrollTop).toBe(46 * 5000 + 7)
})

it('N6 uses folder identity for scroll memory even with identical paths and renamed folders', () => {
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(300)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const translator = createTranslator('en')
  const a = folderIdSchema.parse('a')
  const b = folderIdSchema.parse('b')
  function show(folderId: FolderId | null | undefined, title = 'Shared') {
    const scope = { folderId }
    const start = folderId === b ? 500 : 0
    act(() => root.render(
      <TranslationContext.Provider value={translator}>
        <NoteList {...scope} notes={notes.slice(start, start + 500)} activeNoteId={null}
          isUnfiled={folderId === null} scopeLabel={title} scopePath={'Library / ' + title}
          onCreateNote={vi.fn()} onSelectNote={vi.fn()} onOpenLockedNote={vi.fn()} />
      </TranslationContext.Provider>,
    ))
    return host.querySelector<HTMLUListElement>('.sn-note-list')!
  }
  function scroll(top: number) {
    const list = host.querySelector<HTMLUListElement>('.sn-note-list')!
    act(() => { list.scrollTop = top; list.dispatchEvent(new Event('scroll')) })
  }
  show(a)
  scroll(9207)
  expect(show(b).scrollTop).toBe(0)
  scroll(6909)
  expect(show(a, 'Renamed').scrollTop).toBe(9207)
  expect(show(b).scrollTop).toBe(6909)
  expect(show(undefined).scrollTop).toBe(0)
  scroll(145)
  expect(show(null).scrollTop).toBe(0)
  expect(show(undefined).scrollTop).toBe(145)
})

it('N3 keeps an offscreen height when a dirty note is acknowledged without a visible status change', () => {
  const { list, row, resize, scroll, render } = setup()
  const pending = notes.slice()
  pending[5] = { ...notes[5], syncStatus: 'dirty' }
  render(pending)
  resize(row(5), 95)
  const top = 46 * 4000 + 55 + 7
  scroll(top)
  render(notes)
  expect(list.scrollTop).toBe(top)
  const conflict = notes.slice()
  conflict[5] = { ...notes[5], syncStatus: 'conflict' }
  render(conflict)
  expect(list.scrollTop).toBe(46 * 4000 + 7)
})

it('does not force a row or viewport measurement on a same-position preview update', () => {
  const { list, render, row, resize, viewportReads } = setup()
  resize(row(0), 88)
  const read = vi.spyOn(row(0), 'getBoundingClientRect')
  viewportReads.mockClear()
  const edited = notes.slice()
  edited[0] = { ...notes[0], preview: 'New text' }
  render(edited)
  expect(read).not.toHaveBeenCalled()
  expect(viewportReads).not.toHaveBeenCalled()
  expect(list.scrollTop).toBe(0)
  resize(row(0), 110)
  expect(row(0).getAttribute('data-row-id')).toBe(notes[0].id)
})

it('bridges a large wheel step by the next paint while keeping a bounded window', () => {
  const { list, scroll, row } = setup()
  scroll(46 * 200)
  act(() => { list.dispatchEvent(new WheelEvent('wheel', { deltaY: 1450, bubbles: true })) })
  expect(row(200)).toBeTruthy()
  expect(row(231)).toBeTruthy()
  expect(list.childElementCount).toBeLessThan(100)
  scroll(46 * 231)
  act(() => { list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1450 })) })
  expect(row(200)).toBeTruthy()
  expect(row(231)).toBeTruthy()
  expect(list.childElementCount).toBeLessThan(100)
})

it('offers an explicit keyboard target when the selected card moves above the viewport', () => {
  let emit!: (visible: boolean) => void
  vi.stubGlobal('IntersectionObserver', class {
    callback: (entries: Partial<IntersectionObserverEntry>[]) => void
    constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
      this.callback = callback
    }
    observe(target: Element) {
      emit = visible => this.callback([{ target, isIntersecting: visible }])
    }
    disconnect() {}
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  act(() => root.render(<TranslationContext.Provider value={createTranslator('en')}>
    <NoteList notes={notes} activeNoteId={notes[0].id} onCreateNote={vi.fn()}
      onSelectNote={vi.fn()} onOpenLockedNote={vi.fn()} />
  </TranslationContext.Provider>))
  const card = host.querySelector<HTMLButtonElement>('.sn-note-card[aria-pressed=true]')!
  card.scrollIntoView = vi.fn()
  act(() => emit(false))
  expect(card.scrollIntoView).not.toHaveBeenCalled()
  act(() => host.querySelector<HTMLButtonElement>('.sn-show-current')!.click())
  expect(card.scrollIntoView).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(card)
  act(() => emit(true))
  expect(host.querySelector('.sn-show-current')).toBeNull()
})

it('keeps observing the same active button across saves and disconnects on filtering', () => {
  const observe = vi.fn()
  const disconnect = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    observe = observe
    disconnect = disconnect
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  const render = (items: NoteListItem[], id = notes[0].id) => {
    act(() => root.render(<NoteList notes={items} activeNoteId={id}
      onCreateNote={vi.fn()} onSelectNote={vi.fn()} onOpenLockedNote={vi.fn()} />))
  }
  const saved = { ...notes[0], title: 'Saved' }
  render(notes)
  const original = observe.mock.calls[0][0]
  render([saved, ...notes.slice(1)])
  expect(host.querySelector('[aria-pressed=true]')).toBe(original)
  expect(observe).toHaveBeenCalledOnce()
  expect(disconnect).not.toHaveBeenCalled()
  render([notes[1]])
  expect(disconnect).toHaveBeenCalledOnce()
  render([saved, notes[1]])
  render([saved, notes[1]], notes[1].id)
  expect(observe).toHaveBeenCalledTimes(3)
  expect(observe.mock.calls.at(-1)?.[0]).toBe(host.querySelector('[aria-pressed=true]'))
})

it.each([null, folderIdSchema.parse('elsewhere')])('can reveal the active note outside folder %s', folderId => {
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  const onShowAllNotes = vi.fn()
  const onSearchChange = vi.fn()
  const props = { onShowAllNotes, onSearchChange, activeNoteTitle: 'Active', folderId,
    activeNoteId: notes[0].id, onCreateNote: vi.fn(), onSelectNote: vi.fn(), onOpenLockedNote: vi.fn() }
  const render = (items: NoteListItem[], pending = false) => {
    act(() => root.render(<TranslationContext.Provider value={createTranslator('en')}>
      <NoteList {...props} isSearchPending={pending} notes={items} />
    </TranslationContext.Provider>))
  }
  render([], true)
  expect(host.querySelector('.sn-search-context')).toBeNull()
  render([])
  expect(host.querySelector('.sn-search-context')?.textContent).toContain('Active')
  expect(onShowAllNotes).not.toHaveBeenCalled()
  act(() => host.querySelector<HTMLButtonElement>('.sn-search-context button')!.click())
  expect(onShowAllNotes).toHaveBeenCalledOnce()
  expect(onSearchChange).toHaveBeenCalledWith('')
  render([notes[0]])
  expect(host.querySelector('.sn-search-context')).toBeNull()
})
