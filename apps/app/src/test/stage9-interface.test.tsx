import 'fake-indexeddb/auto'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import { AppWorkspace } from '@/app/App'
import { createChatDocumentFromMessages, createChatFeed } from '@/chat'
import { createDexieDatabase } from '@/local-store/dexie/dexie-db'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { createUnavailableNoteRepository, DefaultNoteRepository } from '@/repository/note-repository'
import { createDraftLocalNote, deviceIdSchema, noteIdSchema, userIdSchema } from '@/shared/contracts'
import type { ChatFeed } from '@/shared/contracts/chat'
import { ChatShell } from '@/ui/components/chat'
import { MobileTabBar } from '@/ui/components/silicon'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { useNoteHistoryViewModel, type NoteHistoryViewModel } from '@/viewmodel/note-history-view-model'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const now = '2026-12-29T02:00:00.000Z'
const userId = userIdSchema.parse('stage9-ui-user')
const deviceId = deviceIdSchema.parse('stage9-ui-device')
const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
  useAppUiStore.setState({ activeNoteId: null, activeFolderId: undefined })
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanup.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return {
    container,
    render: (ui: ReactNode) => act(() => root.render(ui)),
    button: (selector: string) => container.querySelector<HTMLButtonElement>(selector)!,
  }
}

function chatHarness() {
  const { container, render, button } = mount()
  const document = createChatDocumentFromMessages(
    Array.from({ length: 105 }, (_, i) => ({
      id: 'm' + i, createdAt: now,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: i ? 'Regular' : 'Секвойя' }] }],
    })),
  )
  const note = createDraftLocalNote({ id: noteIdSchema.parse('chat-a'), userId, deviceId, now, document })
  const source = createChatFeed(document)
  const action = vi.fn()
  function show(title: string, messages: ChatFeed = source) {
    render(
      <TranslationProvider locale="ru">
        <ChatShell
          note={{ ...note, title }}
          messages={messages}
          onChangeTitle={action}
          onDeleteMessage={action}
          onEditMessage={action}
          onRequestLock={action}
          onSendMessage={action}
          onSetMessagePinned={action}
        />
      </TranslationProvider>,
    )
  }
  return {
    container, show, source, action,
    earlier: () => button('.sn-chat-feed__earlier'),
    tools: () => button('.sn-chat-titlebar__tools-trigger'),
    bubbles: () => container.querySelectorAll('[data-message-id]'),
  }
}

it('persists a chat rename once when Enter causes a blur', () => {
  const { show, container, action } = chatHarness()
  show('First')
  const input = container.querySelector<HTMLInputElement>('.sn-chat-titlebar__title')!
  input.focus()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Second')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(action).toHaveBeenCalledWith('chat-a', 'Second')
  expect(action).toHaveBeenCalledTimes(1)
})

it('keeps the expanded window, open tools, search and keyboard focus on a chat rename', () => {
  const { show, earlier, tools, bubbles, container } = chatHarness()
  show('Первое имя')
  act(() => earlier().click())
  expect(bubbles()).toHaveLength(105)
  act(() => tools().click())
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, text)
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  search.focus()
  type('КВОЙ')
  expect(bubbles()).toHaveLength(1)
  show('Новое имя')
  expect(container.querySelector<HTMLInputElement>('.sn-chat-titlebar__title')?.value).toBe('Новое имя')
  expect(tools().getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(search)
  expect(search.value).toBe('КВОЙ')
  expect(bubbles()[0].getAttribute('data-message-id')).toBe('m0')
  type('')
  expect(bubbles()).toHaveLength(105)
})

it('finishes an in-flight earlier-page request when the chat title changes', async () => {
  const { show, earlier, source, bubbles } = chatHarness()
  let resolve!: () => void
  const loadMore = vi.fn(() => new Promise<void>((done) => { resolve = done }))
  const partial = { ...source, window: { loaded: 100, loadMore } }
  show('Original', partial)
  act(() => earlier().click())
  expect(loadMore).toHaveBeenCalledWith(200)
  show('Renamed', partial)
  expect(earlier().getAttribute('aria-busy')).toBe('true')
  act(() => earlier().click())
  expect(loadMore).toHaveBeenCalledTimes(1)
  await act(async () => { resolve() })
  show('Renamed')
  expect(bubbles()).toHaveLength(105)
})

it('does not inspect any note rows to render the three mobile navigation tabs', () => {
  const { render, container } = mount()
  const read = vi.fn(() => 'dirty')
  const props = {
    activeTab: 'notes' as const, hasRemote: true, onTabChange: vi.fn(),
    pendingOperations: 4, syncStatus: 'idle',
    notes: [{ get syncStatus() { return read() } }],
  }
  render(<MobileTabBar {...props} />)
  expect(container.querySelectorAll('.sn-tab-bar__tab')).toHaveLength(3)
  expect(container.querySelector('.sn-tab-bar__badge')?.textContent).toBe('4')
  expect(read).not.toHaveBeenCalled()
})

async function waitUntil(check: () => boolean) {
  for (let i = 0; i < 120; i++) {
    if (check()) return
    await act(async () => { await new Promise((done) => setTimeout(done, 12)) })
  }
  expect(check()).toBe(true)
}

it('preserves the writer, selection and focus after a rejected version restore', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
  }))
  for (const key of ['getClientRects', 'getBoundingClientRect'] as const) {
    if (key in Range.prototype) continue
    Object.defineProperty(Range.prototype, key, {
      configurable: true, value: () => key === 'getClientRects' ? [] : new DOMRect(),
    })
    cleanup.push(() => { Reflect.deleteProperty(Range.prototype, key) })
  }
  const database = createDexieDatabase('stage9-restore-' + crypto.randomUUID())
  cleanup.push(() => database.delete())
  const repository = new DefaultNoteRepository({
    localStore: new DexieNotesStore({ database }), userId, deviceId,
  })
  const id = await repository.createNote({
    title: 'Old', document: {
      schemaVersion: 1, editor: 'tiptap',
      content: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Keep this selection' }] },
      ] },
    },
  })
  await repository.updateNote(id, { title: 'Current' })
  useAppUiStore.getState().setActiveNote(id)
  const { render, container, button } = mount()
  render(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>)
  const body = () => container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')
  const title = () => container.querySelector<HTMLTextAreaElement>('#sn-editor-title')
  await waitUntil(() => !!body()?.editor && title()?.value === 'Current')
  const editor = body()!.editor
  const input = title()!
  act(() => { editor.commands.setTextSelection({ from: 2, to: 6 }) })
  input.focus()
  input.setSelectionRange(2, 4)
  act(() => container.querySelectorAll<HTMLButtonElement>('.sn-inspector-tab')[2]!.click())
  act(() => button('.sn-inspector-history').click())
  const restore = () => button('.sn-history-item__restore:enabled')
  await waitUntil(() => !!restore())
  let fail!: () => void
  const refused = vi.spyOn(repository, 'restoreNoteVersion').mockImplementationOnce(
    () => new Promise<void>((_, reject) => { fail = () => reject(new Error('Synthetic rejection')) }),
  )
  act(() => restore().click())
  expect(refused).toHaveBeenCalledTimes(1)
  await act(async () => { fail() })
  await waitUntil(() => !!body()?.editor && !!container.querySelector('.sn-history-dialog__error'))
  expect(container.querySelector('.sn-history-dialog__error')?.textContent).toBe('Synthetic rejection')
  act(() => button('.sn-history-dialog__actions button').click())
  expect(body()!.editor === editor).toBe(true)
  expect(editor.state.selection).toMatchObject({ from: 2, to: 6 })
  expect(title() === input).toBe(true)
  expect(document.activeElement === input).toBe(true)
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4])
})

it('distinguishes a committed restore from a failed history refresh and ignores stale errors', async () => {
  const repository = createUnavailableNoteRepository()
  const list = vi.spyOn(repository, 'listNoteVersions').mockResolvedValue([])
  const restore = vi.spyOn(repository, 'restoreNoteVersion').mockResolvedValue(undefined)
  const { render } = mount()
  let current!: NoteHistoryViewModel
  function Probe({ id }: { id: string }) {
    current = useNoteHistoryViewModel(noteIdSchema.parse(id))
    return null
  }
  const show = (id: string) => render(
    <RepositoryProvider repository={repository}><Probe id={id} /></RepositoryProvider>,
  )
  show('note-a')
  await waitUntil(() => !current.isLoading)
  list.mockRejectedValueOnce(new Error('Synthetic refresh failure'))
  await act(async () => { expect(await current.restore('original')).toBe(true) })
  expect(current.error).toBe('Synthetic refresh failure')
  let rejectOld!: () => void
  restore.mockImplementationOnce(() => new Promise<void>((_, reject) => {
    rejectOld = () => reject(new Error('Old request failed'))
  }))
  let result!: Promise<boolean>
  act(() => { result = current.restore('older') })
  expect(current.isRestoring).toBe(true)
  show('note-b')
  await waitUntil(() => !current.isLoading)
  await act(async () => {
    rejectOld()
    expect(await result).toBe(false)
  })
  expect(current.isRestoring).toBe(false)
  expect(current.error).toBeNull()
})

it('mounts an editable note before the library resolves and preserves it on list refresh', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const database = createDexieDatabase('stage10-priority-' + crypto.randomUUID())
  cleanup.push(() => database.delete())
  const store = new DexieNotesStore({ database })
  const repository = new DefaultNoteRepository({ localStore: store, userId, deviceId })
  const sibling = await repository.createNote({ title: 'Sibling' })
  const id = await repository.createNote({ title: 'Ready first' })
  const listNotes = store.listNotes.bind(store)
  let resume!: () => void
  const pending = new Promise<void>(ready => { resume = ready })
  const list = vi.spyOn(store, 'listNotes').mockImplementation(async ids => {
    await pending
    return listNotes(ids)
  })
  const read = vi.spyOn(store, 'getWorkspaceNote')
  useAppUiStore.getState().setActiveNote(id)
  const { render, container } = mount()
  render(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>)
  const title = () => container.querySelector<HTMLInputElement>('#sn-editor-title')
  const body = () => container.querySelector('.sn-tiptap-prosemirror[contenteditable="true"]')
  try {
    await waitUntil(() => !!body() && title()?.value === 'Ready first' && list.mock.calls.length > 0)
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(list.mock.invocationCallOrder[0])
    expect(container.querySelectorAll('.sn-note-card')).toHaveLength(0)
    const editor = body()
    const input = title()!
    input.focus()
    input.setSelectionRange(1, 4)
    resume()
    await waitUntil(() => container.querySelectorAll('.sn-note-card').length === 2)
    expect(body()).toBe(editor)
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4])
    const requests = list.mock.calls.length
    act(() => useAppUiStore.getState().setActiveNote(sibling))
    await waitUntil(() => title()?.value === 'Sibling')
    expect(list).toHaveBeenCalledTimes(requests)
  } finally { resume() }
})

it('opens the library even if the initial note is stalled and honours a later selection', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const database = createDexieDatabase('stage10-stalled-' + crypto.randomUUID())
  cleanup.push(() => database.delete())
  const store = new DexieNotesStore({ database })
  const repository = new DefaultNoteRepository({ localStore: store, userId, deviceId })
  const sibling = await repository.createNote({ title: 'Available' })
  const id = await repository.createNote({ title: 'Blocked' })
  let resume!: () => void
  const pending = new Promise<void>(ready => { resume = ready })
  const read = store.getWorkspaceNote.bind(store)
  vi.spyOn(store, 'getWorkspaceNote').mockImplementation(async (target, limit) => {
    if (target === id) await pending
    return read(target, limit)
  })
  useAppUiStore.getState().setActiveNote(id)
  const { render, container } = mount()
  render(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>)
  try {
    await waitUntil(() => container.querySelectorAll('.sn-note-card').length === 2)
    const other = [...container.querySelectorAll<HTMLButtonElement>('.sn-note-card')]
      .find(button => button.textContent?.includes('Available'))!
    act(() => other.click())
    await waitUntil(() => container.querySelector<HTMLInputElement>('#sn-editor-title')?.value === 'Available')
    await act(async () => { resume(); await pending })
    expect(useAppUiStore.getState().activeNoteId).toBe(sibling)
  } finally { resume() }
})

it('shows the shell while the index is pending and ignores a hint after a manual selection', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const database = createDexieDatabase('stage10-hint-' + crypto.randomUUID())
  cleanup.push(() => database.delete())
  const store = new DexieNotesStore({ database })
  const repository = new DefaultNoteRepository({ localStore: store, userId, deviceId })
  const picked = await repository.createNote({ title: 'My choice' })
  const late = await repository.createNote({ title: 'Late hint' })
  let resume!: () => void
  const pending = new Promise<void>(ready => { resume = ready })
  const hint = vi.spyOn(repository, 'firstVisibleNoteId').mockImplementation(async () => {
    await pending
    return late
  })
  const list = vi.spyOn(store, 'listNotes')
  const { render, container } = mount()
  const startupSelection = repository.firstVisibleNoteId()
  render(<RepositoryProvider repository={repository} startupSelection={startupSelection}>
    <AppWorkspace />
  </RepositoryProvider>)
  try {
    expect(container.querySelector('.sn-note-list-shell')).toBeTruthy()
    expect(hint).toHaveBeenCalledTimes(1)
    expect(list).not.toHaveBeenCalled()
    act(() => useAppUiStore.getState().setActiveNote(picked))
    await act(async () => { resume(); await pending })
    await waitUntil(() => container.querySelector<HTMLInputElement>('#sn-editor-title')?.value === 'My choice')
    expect(useAppUiStore.getState().activeNoteId).toBe(picked)
  } finally { resume() }
})
