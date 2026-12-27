import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { noteListSignature } from '@/repository/live-query'
import { noteIdSchema, type NoteListItem } from '@/shared/contracts'
import { createTranslator } from '@/shared/i18n'
import { NoteList } from '@/ui/components/notes/NoteList'
import { TranslationContext } from '@/ui/i18n/translation-context'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
  vi.restoreAllMocks()
})

const notes: NoteListItem[] = Array.from({ length: 12 }, (_, i) => ({
  id: noteIdSchema.parse('id_' + i), title: 'Title ' + i, preview: 'Text',
  parentFolderId: null, isLocked: false, syncStatus: 'synced',
  updatedAt: '2020-01-02T12:00:00Z', tags: ['one'], propertyMarkers: ['important'],
}))

it('publishes marker and chat changes even at equal timestamps and handles separators in text', () => {
  const first = notes[0]
  const signature = (change: Partial<NoteListItem>) => noteListSignature([{ ...first, ...change }])
  expect(signature({ propertyMarkers: [] })).not.toBe(signature({}))
  expect(signature({ kind: 'chat' })).not.toBe(signature({}))
  expect(signature({ title: 'a\u0001b', preview: 'c' })).not.toBe(
    signature({ title: 'a', preview: 'b\u0001c' }),
  )
})

function setup() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup.push(() => { act(() => root.unmount()); host.remove() })
  const translator = createTranslator('en')
  const format = vi.spyOn(translator, 'formatDateTime')
  function render(props: Partial<ComponentProps<typeof NoteList>> = {}) {
    format.mockClear()
    act(() => root.render(
      <TranslationContext.Provider value={translator}>
        <NoteList notes={notes} activeNoteId={notes[0].id} onCreateNote={vi.fn()}
          onSelectNote={vi.fn()} onOpenLockedNote={vi.fn()} onMoveNote={vi.fn()}
          onDeleteNote={vi.fn()} onDragNoteStart={vi.fn()} {...props} />
      </TranslationContext.Provider>,
    ))
    return format.mock.calls.length
  }
  return { host, render }
}

it('skips unchanged cards with fresh handlers, cloned rows and an unrelated search keystroke', () => {
  const { render } = setup()
  expect(render()).toBe(12)
  expect(render({ searchQuery: 'q', isSearchPending: true })).toBe(0)
  const clone = structuredClone(notes)
  expect(render({ notes: clone, activeNoteId: notes[2].id })).toBe(2)
  const changed = structuredClone(notes)
  changed[5].title = 'Changed'
  expect(render({ notes: changed, activeNoteId: notes[2].id })).toBe(1)
})

it('uses the latest handlers and displays changed markers, lock state and title on the same row', () => {
  const { render, host } = setup()
  const select = vi.fn()
  const unlock = vi.fn()
  const move = vi.fn()
  render()
  const card = host.querySelector<HTMLButtonElement>('.sn-note-card')!
  act(() => card.focus())
  render({ onSelectNote: select, onMoveNote: move })
  expect(document.activeElement).toBe(card)
  act(() => card.click())
  expect(select).toHaveBeenCalledWith(notes[0].id)
  act(() => host.querySelector<HTMLButtonElement>('.sn-note-card__actions-trigger')!.click())
  act(() => host.querySelector<HTMLButtonElement>('[role=menuitem]')!.click())
  expect(move).toHaveBeenCalledWith(notes[0].id)
  const next = structuredClone(notes)
  next[0] = { ...next[0], propertyMarkers: [], kind: 'chat' }
  render({ notes: next })
  expect(card.querySelector('.sn-note-card__markers')).toBeNull()
  expect(card.querySelector('.sn-note-card__kind')).not.toBeNull()
  const locked = { ...next[0], isLocked: true, title: 'Locked note', preview: '' }
  render({ notes: [locked], onOpenLockedNote: unlock })
  expect(card.textContent).not.toContain('Title 0')
  act(() => card.click())
  expect(unlock).toHaveBeenCalledWith(notes[0].id)
})

it('reorders keyed rows without repainting their contents or changing the menu target', () => {
  const { render, host } = setup()
  render()
  const initial = host.querySelectorAll<HTMLButtonElement>('.sn-note-card')[4]
  const reordered = structuredClone(notes)
  reordered.unshift(...reordered.splice(4, 1))
  const remove = vi.fn()
  expect(render({ notes: reordered, onDeleteNote: remove })).toBe(0)
  expect(host.querySelector('.sn-note-card')).toBe(initial)
  act(() => host.querySelector<HTMLButtonElement>('.sn-note-card__actions-trigger')!.click())
  act(() => host.querySelector<HTMLButtonElement>('.sn-note-card__menu-danger')!.click())
  expect(remove).toHaveBeenCalledWith(notes[4].id)
  render({ notes: reordered, onDeleteNote: undefined, onDragNoteStart: undefined })
  expect(host.querySelector('.sn-note-card__actions-trigger')).toBeNull()
  expect(host.querySelector('.sn-note-card-wrap')?.getAttribute('draggable')).toBe('false')
})
