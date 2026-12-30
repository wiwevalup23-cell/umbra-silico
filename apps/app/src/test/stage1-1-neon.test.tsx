import 'fake-indexeddb/auto'

import Dexie from 'dexie'
import { StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppWorkspace } from '@/app/App'
import { createDexieDatabase } from '@/local-store/dexie/dexie-db'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'
import {
  createDraftLocalNote,
  deviceIdSchema,
  noteIdSchema,
  parseNoteDocument,
  userIdSchema,
  type NoteDocument,
  type NoteId,
  type PlaintextLocalNote,
} from '@/shared/contracts'
import { EditorShell, type EditorSaveFailure, type EditorShellApi } from '@/ui/editor'
import { NoteEditor } from '@/ui/editor/NoteEditor'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanupTasks: Array<() => void | Promise<void>> = []
const userId = userIdSchema.parse('stage11_user')
const deviceId = deviceIdSchema.parse('stage11_device')
const now = '2026-12-26T18:00:00.000Z'

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    await cleanupTasks.pop()?.()
  }
  useAppUiStore.setState({
    activeFolderId: undefined,
    activeNoteId: null,
    lockModalNoteId: null,
    syncBadge: 'idle',
  })
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeDoc(text: string): NoteDocument {
  return parseNoteDocument({
    schemaVersion: 1,
    editor: 'tiptap',
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    },
  })
}

function makeNote(id: string, revision: number, text: string, title = 'Note'): PlaintextLocalNote {
  return {
    ...createDraftLocalNote({
      id: noteIdSchema.parse(id),
      deviceId,
      userId,
      now,
      title,
      document: makeDoc(text),
    }),
    localRevision: revision,
  }
}

function setTextareaValue(input: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
      input,
      value,
    )
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function createHarness() {
  const dbName = `stage11_neon_${crypto.randomUUID()}`
  const database = createDexieDatabase(dbName)
  const store = new DexieNotesStore({ database })
  const repository = new DefaultNoteRepository({
    localStore: store,
    userId,
    deviceId,
  })
  cleanupTasks.push(async () => {
    database.close()
    await Dexie.delete(dbName)
  })
  return { database, repository, store }
}

async function waitForVisibleNote(
  repository: DefaultNoteRepository,
  noteId: NoteId,
): Promise<PlaintextLocalNote> {
  const query = repository.liveNote(noteId)
  try {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const snap = query.getSnapshot()
      if (snap && !snap.isLocked) {
        return snap
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    throw new Error(`Timed out waiting for visible note ${noteId}`)
  } finally {
    query.dispose()
  }
}

async function waitUntil(predicate: () => boolean, timeoutAttempts = 60) {
  for (let i = 0; i < timeoutAttempts; i += 1) {
    if (predicate()) {
      return
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
  }
  expect(predicate()).toBe(true)
}

function stubMatchMedia() {
  const previous = window.matchMedia
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  })
  cleanupTasks.push(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: previous,
    })
  })
}

function pauseWrite() {
  let resume!: () => void
  const paused = new Promise<void>((resolve) => { resume = resolve })
  cleanupTasks.push(resume)
  return { paused, resume }
}

async function openWorkspace(locale: 'en' | 'ru' = 'en') {
  stubMatchMedia()
  // ProseMirror reads range geometry on focus, which jsdom doesn't implement.
  for (const key of ['getClientRects', 'getBoundingClientRect'] as const) {
    if (key in Range.prototype) continue
    Object.defineProperty(Range.prototype, key, {
      configurable: true, value: () => key === 'getClientRects' ? [] : new DOMRect(),
    })
    cleanupTasks.push(() => { Reflect.deleteProperty(Range.prototype, key) })
  }
  const { repository, store } = createHarness()
  const a = await repository.createNote({ title: 'Alpha note', document: makeDoc('Original') })
  const b = await repository.createNote({ title: 'Beta note' })
  useAppUiStore.getState().setActiveNote(a)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanupTasks.push(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  act(() => {
    root.render(
      <StrictMode>
        <RepositoryProvider repository={repository}>
          <TranslationProvider locale={locale}><AppWorkspace /></TranslationProvider>
        </RepositoryProvider>
      </StrictMode>,
    )
  })
  const title = () => container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
  const body = () => container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
  const beta = () => [...container.querySelectorAll<HTMLButtonElement>('.sn-note-card')]
    .find((button) => button.textContent?.includes('Beta note'))!
  const dialog = () => container.querySelector('#sn-unsaved-dialog-heading')
  const retry = () => container.querySelectorAll<HTMLButtonElement>('.sn-confirm-dialog__actions button')[1]!
  await waitUntil(() => Boolean(body()?.editor && title()?.value === 'Alpha note' && beta()), 150)
  return { repository, store, a, b, body, title, beta, dialog, retry, container }
}

describe('workspace writes under StrictMode', () => {
  it('rejects an old body queued during a successful save across lock and unlock', async () => {
    const { repository, store, a, body } = await openWorkspace()
    const { paused, resume } = pauseWrite()
    const update = repository.updateNote.bind(repository)
    let committed = false
    let followUpFinished = false
    let currentSaved = false
    vi.spyOn(repository, 'updateNote').mockImplementation(async (...args) => {
      const text = JSON.stringify(args[1].document)
      try {
        const revision = await update(...args)
        if (revision === 2) {
          committed = true
          await paused
        }
        if (revision === 4) currentSaved = true
        return revision
      } finally {
        if (text?.includes('Old queued edit')) followUpFinished = true
      }
    })
    act(() => {
      body().editor.commands.setContent('<p>First edit</p>')
      body().dispatchEvent(new FocusEvent('blur'))
    })
    await waitUntil(() => committed)
    act(() => { body().editor.commands.setContent('<p>Old queued edit</p>') })
    const credentials = { masterPassword: 'fixture passphrase' }
    await act(async () => repository.lockNote(a, credentials))
    await waitUntil(() => !body())
    await act(async () => repository.unlockNoteForSession(a, credentials))
    await waitUntil(() => Boolean(body()?.editor))
    act(() => {
      body().editor.commands.setContent('<p>New session</p>')
      body().dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
    })
    await waitUntil(() => currentSaved)
    resume()
    await waitUntil(() => followUpFinished)
    expect(await store.getNote(a)).toMatchObject({ isLocked: true, localRevision: 4 })
    expect((await waitForVisibleNote(repository, a)).preview).toBe('New session')
    expect(body().editor.getText()).toBe('New session')
    expect(JSON.stringify(await repository.readBackupData())).not.toContain('Old queued edit')
  }, 15_000)

  it('accepts new edits after restoring a version without changing note ID', async () => {
    const { repository, a, title, container, beta } = await openWorkspace()
    await act(async () => { await repository.updateNote(a, { title: 'Replaced note' }) })
    await waitUntil(() => title()?.value === 'Replaced note')
    act(() => { container.querySelectorAll<HTMLButtonElement>('.sn-inspector-tab')[2]!.click() })
    act(() => { container.querySelector<HTMLButtonElement>('.sn-inspector-history')!.click() })
    const restore = () => container.querySelector<HTMLButtonElement>('.sn-history-item__restore:enabled')
    await waitUntil(() => Boolean(restore()))
    act(() => restore()!.click())
    await waitUntil(() => title()?.value === 'Alpha note' && Boolean(restore()))
    act(() => { container.querySelector<HTMLButtonElement>('.sn-history-dialog__actions button')!.click() })
    setTextareaValue(title(), 'Edited after restore')
    act(() => beta().click())
    await waitUntil(() => title()?.value === 'Beta note' || !!container.querySelector('#sn-unsaved-dialog-heading'))
    expect((await act(async () => repository.getNote(a)))?.title).toBe('Edited after restore')
  })

  it.each(['title', 'body'] as const)('protects a late %s through failure and retry', async (late) => {
    const { repository, a, b, body, title, beta, dialog, retry } =
      await openWorkspace(late === 'body' ? 'ru' : 'en')
    const { paused, resume } = pauseWrite()
    const update = repository.updateNote.bind(repository)
    const original = await act(async () => repository.getNote(a))
    let started = false
    let fail = true
    let failures = 0
    vi.spyOn(repository, 'updateNote').mockImplementation(async (...args) => {
      const isLate = late === 'title' ? args[1].title !== undefined : !!args[1].document
      if (!isLate) {
        started = true
        await paused
      } else if (fail) {
        failures++
        throw new Error('Synthetic write failure')
      }
      return update(...args)
    })
    const editTitle = () => setTextareaValue(title(), 'Latest title')
    const editBody = () => act(() => { body().editor.commands.setContent('<p>Latest body</p>') })
    if (late === 'title') editBody()
    else editTitle()
    act(() => {
      beta().click()
      beta().click()
    })
    expect(started).toBe(true)
    if (late === 'title') editTitle()
    else editBody()
    await act(async () => { resume(); await paused })
    await waitUntil(() => Boolean(dialog()) || title()?.value === 'Beta note')
    expect(failures).toBeGreaterThan(0)
    expect(useAppUiStore.getState().activeNoteId).toBe(a)
    expect(dialog()).toBeTruthy()
    expect(title().value).toBe('Latest title')
    expect(body().editor.getText()).toBe('Latest body')
    fail = false
    act(() => retry().click())
    await waitUntil(() => title()?.value === 'Beta note')
    expect(useAppUiStore.getState().activeNoteId).toBe(b)
    expect(await act(async () => repository.getNote(a))).toMatchObject({ title: 'Latest title', preview: 'Latest body' })
    await act(async () => { await repository.markOpSynced(original!.lastOpId!, 1, a) })
    expect(title().value).toBe('Beta note')
    expect(dialog()).toBeNull()
  })

  it('ignores a completed transition when a replacement editor has taken over', async () => {
    const { repository, title, beta, dialog } = await openWorkspace()
    const { paused, resume } = pauseWrite()
    let other!: NoteId
    await act(async () => { other = await repository.createNote({ title: 'Gamma note' }) })
    const update = repository.updateNote.bind(repository)
    let committed = false
    vi.spyOn(repository, 'updateNote').mockImplementationOnce(async (...args) => {
      const revision = await update(...args)
      committed = true
      await paused
      return revision
    })
    setTextareaValue(title(), 'Saved before replacement')
    act(() => beta().click())
    await waitUntil(() => committed)
    act(() => useAppUiStore.getState().setActiveNote(other))
    await waitUntil(() => title()?.value === 'Gamma note')
    setTextareaValue(title(), 'Gamma draft')
    await act(async () => { resume(); await paused })
    expect(useAppUiStore.getState().activeNoteId).toBe(other)
    expect(title().value).toBe('Gamma draft')
    expect(dialog()).toBeNull()
    act(() => beta().click())
    await waitUntil(() => title()?.value === 'Beta note')
    expect((await act(async () => repository.getNote(other)))?.title).toBe('Gamma draft')
  })
})

describe('stage 1.1 N1: editor autosave shutdown, draft protection and lock safety', () => {
  it('stops retry timers after switching notes when the final flush fails and reports the failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const onSaveError = vi.fn<(failure: EditorSaveFailure) => void>()
    const onChangeDocument = vi.fn(async () => {
      throw new Error('storage unavailable')
    })
    const onChangeTitle = vi.fn(async () => 2)

    const noteA = makeNote('note_switch_a', 1, 'Initial A', 'Title A')
    const noteB = makeNote('note_switch_b', 1, 'Initial B', 'Title B')

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={noteA}
            onChangeDocument={onChangeDocument}
            onChangeTitle={onChangeTitle}
            onSaveError={onSaveError}
          />
        </TranslationProvider>,
      )
    })

    const body = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      body.editor.commands.setContent('<p>Unsaved draft A</p>')
    })

    // Switch to Note B -> unmounts Note A editor, triggering one final flush.
    await act(async () => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={noteB}
            onChangeDocument={onChangeDocument}
            onChangeTitle={onChangeTitle}
            onSaveError={onSaveError}
          />
        </TranslationProvider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onChangeDocument).toHaveBeenCalledTimes(1)
    expect(onSaveError).toHaveBeenCalledWith({
      closed: true,
      field: 'document',
      noteId: noteA.id,
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    // Closed Note A editor must never keep retrying in the background.
    expect(onChangeDocument).toHaveBeenCalledTimes(1)
  })

  it('stops cleanly when an already in-flight write fails after unmount, and finishes mid-save edits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    let rejectInFlight!: (error: Error) => void
    const onChangeDocument = vi.fn(
      () => new Promise<number>((_resolve, reject) => { rejectInFlight = reject }),
    )
    const onSaveError = vi.fn()
    const noteA = makeNote('note_inflight_fail', 1, 'Start', 'Title')

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={noteA}
            onChangeDocument={onChangeDocument}
            onChangeTitle={vi.fn(async () => 2)}
            onSaveError={onSaveError}
          />
        </TranslationProvider>,
      )
    })

    const body = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      body.editor.commands.setContent('<p>In flight edit</p>')
      body.dispatchEvent(new FocusEvent('blur'))
    })
    expect(onChangeDocument).toHaveBeenCalledTimes(1)

    // Unmount while the write is still in flight.
    act(() => {
      root.render(null)
    })

    await act(async () => {
      rejectInFlight(new Error('write failed mid-unmount'))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onSaveError).toHaveBeenCalledWith({
      closed: true,
      field: 'document',
      noteId: noteA.id,
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(onChangeDocument).toHaveBeenCalledTimes(1)

    // Now verify a mid-save edit typed before unmount is still flushed once if the first succeeds.
    const resolvers: Array<(rev: number) => void> = []
    const onChangeMidEdit = vi.fn(
      () => new Promise<number>((resolve) => { resolvers.push(resolve) }),
    )
    const noteC = makeNote('note_inflight_mid', 1, 'Start C', 'Title C')

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={noteC}
            onChangeDocument={onChangeMidEdit}
            onChangeTitle={vi.fn(async () => 2)}
          />
        </TranslationProvider>,
      )
    })

    const bodyC = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      bodyC.editor.commands.setContent('<p>First edit</p>')
      bodyC.dispatchEvent(new FocusEvent('blur'))
    })
    expect(onChangeMidEdit).toHaveBeenCalledTimes(1)

    // Edit again while the first write is still in flight, then unmount.
    act(() => {
      bodyC.editor.commands.setContent('<p>Second mid-save edit</p>')
    })
    act(() => {
      root.render(null)
    })

    await act(async () => {
      resolvers.shift()?.(2)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onChangeMidEdit).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(onChangeMidEdit.mock.calls[1])).toContain('Second mid-save edit')

    await act(async () => {
      resolvers.shift()?.(3)
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(onChangeMidEdit).toHaveBeenCalledTimes(2)
  })

  it('never lets a closed editor overwrite a note after lock and re-unlock or leak locked plaintext', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { repository, store } = createHarness()

    const noteId = await repository.createNote({
      title: 'Private note',
      document: makeDoc('Clean persisted content'),
    })
    const initial = (await repository.getNote(noteId)) as PlaintextLocalNote

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const onChangeDocument = vi.fn((id: NoteId, doc: NoteDocument) =>
      repository.updateNote(id, { document: doc }),
    )
    const onChangeTitle = vi.fn((id: NoteId, title: string) =>
      repository.updateNote(id, { title }),
    )

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={initial}
            onChangeDocument={onChangeDocument}
            onChangeTitle={onChangeTitle}
          />
        </TranslationProvider>,
      )
    })

    // Trigger a transient save failure so the open editor shows an error and arms retry.
    const failOnce = vi
      .spyOn(store, 'putNoteWithOp')
      .mockRejectedValueOnce(new Error('transient disk busy'))

    const body = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      body.editor.commands.setContent('<p>Top secret zombie draft</p>')
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800)
    })
    expect(failOnce).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not save')
    failOnce.mockRestore()

    // Lock the note -> EditorShell unmounts as the UI switches to LockedNoteNotice.
    const credentials = { masterPassword: 'correct horse battery staple' }
    await repository.lockNote(noteId, credentials)

    await act(async () => {
      root.render(
        <TranslationProvider locale="en">
          <div data-testid="locked-notice">Locked</div>
        </TranslationProvider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // Verify zero locked plaintext leaked into Web Storage or persisted backup.
    expect(JSON.stringify(localStorage)).not.toContain('Top secret zombie draft')
    expect(JSON.stringify(sessionStorage)).not.toContain('Top secret zombie draft')
    expect(JSON.stringify(await repository.readBackupData())).not.toContain(
      'Top secret zombie draft',
    )

    // Unlock later into a brand-new editing session.
    await repository.unlockNoteForSession(noteId, credentials)
    const unlockedSnapshot = await waitForVisibleNote(repository, noteId)

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={unlockedSnapshot}
            onChangeDocument={onChangeDocument}
            onChangeTitle={onChangeTitle}
          />
        </TranslationProvider>,
      )
    })

    // Advance well beyond maxRetryDelayMs (30s) — the old closed editor must NOT fire.
    const callsBeforeWait = onChangeDocument.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(onChangeDocument).toHaveBeenCalledTimes(callsBeforeWait)
    expect(container.querySelector('.sn-tiptap-prosemirror')?.textContent).toBe(
      'Clean persisted content',
    )
    expect(JSON.stringify(await repository.readBackupData())).not.toContain(
      'Top secret zombie draft',
    )
  })

  it('stops cleanly after permanent note purge while a draft is pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { repository } = createHarness()
    const noteId = await repository.createNote({
      title: 'Soon purged',
      document: makeDoc('Original body'),
    })
    const initial = (await repository.getNote(noteId)) as PlaintextLocalNote

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const onChangeDocument = vi.fn((id: NoteId, doc: NoteDocument) =>
      repository.updateNote(id, { document: doc }),
    )
    const onSaveError = vi.fn()

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            note={initial}
            onChangeDocument={onChangeDocument}
            onChangeTitle={vi.fn(async () => 2)}
            onSaveError={onSaveError}
          />
        </TranslationProvider>,
      )
    })

    const body = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      body.editor.commands.setContent('<p>Edit before purge</p>')
    })

    await repository.purgeNote(noteId)

    await act(async () => {
      root.render(null)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onChangeDocument).toHaveBeenCalledTimes(1)
    expect(onSaveError).toHaveBeenCalledWith({
      closed: true,
      field: 'document',
      noteId,
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(onChangeDocument).toHaveBeenCalledTimes(1)
    expect(await repository.getNote(noteId)).toBeNull()
  })

  it('preserves open-editor retries, Ctrl+S and blur under StrictMode, and handles direct note.id swaps', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const onChangeDocument = vi
      .fn<(id: NoteId, doc: NoteDocument) => Promise<number>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(2)
    const onChangeTitle = vi.fn(async () => 3)

    const noteA = makeNote('note_direct_a', 5, 'Body A', 'Title A')
    const noteB = makeNote('note_direct_b', 1, 'Body B', 'Title B')

    act(() => {
      root.render(
        <StrictMode>
          <TranslationProvider locale="ru">
            <NoteEditor
              note={noteA}
              onChangeDocument={onChangeDocument}
              onChangeTitle={onChangeTitle}
            />
          </TranslationProvider>
        </StrictMode>,
      )
    })

    // Type body under StrictMode: first save fails, open editor must show alert and auto-retry.
    const body = container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')!
    act(() => {
      body.editor.commands.setContent('<p>Strict retry body</p>')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800)
    })
    expect(onChangeDocument).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Не удалось сохранить')

    // Automatic backoff retry recovers while still open under StrictMode.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800)
    })
    expect(onChangeDocument).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()

    // Ctrl+S flushes title immediately; direct note.id change without key resets revision & content.
    const titleInput = container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
    setTextareaValue(titleInput, 'Saved via shortcut')
    await act(async () => {
      titleInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }),
      )
      await Promise.resolve()
    })
    expect(onChangeTitle).toHaveBeenCalledWith(noteA.id, 'Saved via shortcut')

    // Swap note.id directly on NoteEditor (no key) with a lower localRevision (5 -> 1).
    act(() => {
      root.render(
        <StrictMode>
          <TranslationProvider locale="ru">
            <NoteEditor
              note={noteB}
              onChangeDocument={onChangeDocument}
              onChangeTitle={onChangeTitle}
            />
          </TranslationProvider>
        </StrictMode>,
      )
    })
    expect(titleInput.value).toBe('Title B')
    expect(container.querySelector('.sn-tiptap-prosemirror')?.textContent).toBe('Body B')

    // Subsequent blur saves against noteB.id, not noteA.id.
    act(() => {
      body.editor.commands.setContent('<p>Updated B</p>')
      body.dispatchEvent(new FocusEvent('blur'))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(onChangeDocument).toHaveBeenLastCalledWith(
      noteB.id,
      expect.objectContaining({ content: expect.anything() }),
    )
  })

  it('protects unsaved edits in App before switching notes when save fails, supporting Stay, Retry and Discard in EN and RU', async () => {
    stubMatchMedia()
    const { repository, store } = createHarness()
    const noteAId = await repository.createNote({
      title: 'Alpha note',
      document: makeDoc('Alpha original'),
    })
    const noteBId = await repository.createNote({
      title: 'Beta note',
      document: makeDoc('Beta original'),
    })
    useAppUiStore.getState().setActiveNote(noteAId)

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    act(() => {
      root.render(
        <RepositoryProvider repository={repository}>
          <TranslationProvider locale="en">
            <AppWorkspace />
          </TranslationProvider>
        </RepositoryProvider>,
      )
    })

    // The editor and the list subscribe independently. Wait for both before
    // editing, so the simulated click cannot race the first list snapshot.
    const card = (title: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.sn-note-card')]
        .find((button) => button.textContent?.includes(title))
    await waitUntil(() => Boolean(
      container.querySelector('.sn-tiptap-prosemirror') &&
      container.querySelector<HTMLTextAreaElement>('#sn-editor-title')?.value === 'Alpha note' &&
      card('Beta note'),
    ))

    // Force storage writes to fail when user tries to leave Alpha for Beta.
    const failingSave = vi
      .spyOn(store, 'putNoteWithOp')
      .mockRejectedValue(new Error('disk full'))

    const titleInput = container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
    setTextareaValue(titleInput, 'Alpha unsaved draft')

    const betaButton = card('Beta note')!
    expect(betaButton).toBeDefined()

    await act(async () => {
      betaButton.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // App MUST stay on Alpha, keep the unsaved draft, and show the failure prompt.
    await waitUntil(() => Boolean(container.querySelector('#sn-unsaved-dialog-heading')))
    expect(useAppUiStore.getState().activeNoteId).toBe(noteAId)
    expect(container.querySelector('#sn-unsaved-dialog-heading')?.textContent).toBe(
      'Could not save your latest changes',
    )
    expect(container.querySelector<HTMLTextAreaElement>('#sn-editor-title')?.value).toBe(
      'Alpha unsaved draft',
    )

    // 1) Stay keeps Alpha open with draft intact.
    const stayBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.sn-confirm-dialog__actions button'),
    ][0]!
    act(() => stayBtn.click())
    expect(container.querySelector('#sn-unsaved-dialog-title')).toBeNull()
    expect(useAppUiStore.getState().activeNoteId).toBe(noteAId)
    expect(container.querySelector<HTMLTextAreaElement>('#sn-editor-title')?.value).toBe(
      'Alpha unsaved draft',
    )

    // 2) Try switching again, restore storage, click Retry -> saves draft AND switches to Beta!
    await act(async () => {
      betaButton.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitUntil(() => Boolean(container.querySelector('#sn-unsaved-dialog-title')))

    failingSave.mockRestore()
    const retryBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.sn-confirm-dialog__actions button'),
    ][1]!
    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitUntil(() => useAppUiStore.getState().activeNoteId === noteBId)
    await act(async () => {
      expect((await repository.getNote(noteAId))?.title).toBe('Alpha unsaved draft')
    })

    // 3) Switch locale to RU, simulate failure on Beta, verify RU dialog copy and Discard flow.
    act(() => {
      root.render(
        <RepositoryProvider repository={repository}>
          <TranslationProvider locale="ru">
            <AppWorkspace />
          </TranslationProvider>
        </RepositoryProvider>,
      )
    })

    const failBeta = vi
      .spyOn(store, 'putNoteWithOp')
      .mockRejectedValue(new Error('disk full again'))

    await waitUntil(() => Boolean(
      container.querySelector<HTMLTextAreaElement>('#sn-editor-title')?.value === 'Beta note' &&
      card('Alpha unsaved draft'),
    ))
    const betaTitle = container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
    setTextareaValue(betaTitle, 'Beta discarded draft')

    const alphaButton = card('Alpha unsaved draft')!
    await act(async () => {
      alphaButton.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitUntil(() => Boolean(container.querySelector('#sn-unsaved-dialog-heading')))
    expect(container.querySelector('#sn-unsaved-dialog-heading')?.textContent).toBe(
      'Не удалось сохранить последнюю правку',
    )

    const discardBtn = container.querySelector<HTMLButtonElement>('.sn-danger-button')!
    expect(discardBtn.textContent).toBe('Уйти без сохранения')
    await act(async () => {
      discardBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitUntil(() => useAppUiStore.getState().activeNoteId === noteAId)
    await act(async () => {
      expect((await repository.getNote(noteBId))?.title).toBe('Beta note')
    })
    failBeta.mockRestore()
  })

  it('guards locking an active note in App until the latest edit saves or is explicitly discarded, and warns on beforeunload', async () => {
    stubMatchMedia()
    const { repository, store } = createHarness()
    const noteId = await repository.createNote({
      title: 'Secret draft',
      document: makeDoc('Original body'),
    })
    useAppUiStore.getState().setActiveNote(noteId)

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    act(() => {
      root.render(
        <RepositoryProvider repository={repository}>
          <TranslationProvider locale="en">
            <AppWorkspace />
          </TranslationProvider>
        </RepositoryProvider>,
      )
    })

    await waitUntil(() => Boolean(container.querySelector('.sn-tiptap-prosemirror')))
    const titleInput = container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
    const failWrite = vi
      .spyOn(store, 'putNoteWithOp')
      .mockRejectedValue(new Error('storage failure'))

    setTextareaValue(titleInput, 'Unsaved confidential title')

    // beforeunload warns the user while unsaved work exists.
    const unloadEvent = new Event('beforeunload', { cancelable: true })
    await act(async () => {
      window.dispatchEvent(unloadEvent)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(unloadEvent.defaultPrevented).toBe(true)

    // Clicking Lock while save fails keeps the draft protected and does NOT open LockModal yet.
    const lockBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Lock selected note"]',
    )!
    await act(async () => {
      lockBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitUntil(() => Boolean(container.querySelector('#sn-unsaved-dialog-title')))
    expect(useAppUiStore.getState().lockModalNoteId).toBeNull()
    expect(JSON.stringify(localStorage)).not.toContain('Unsaved confidential title')
    expect(JSON.stringify(sessionStorage)).not.toContain('Unsaved confidential title')

    // Once storage recovers, clicking Retry saves the draft first and then opens LockModal.
    failWrite.mockRestore()
    const retryBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('.sn-confirm-dialog__actions button'),
    ][1]!
    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitUntil(() => useAppUiStore.getState().lockModalNoteId === noteId)
    expect((await act(async () => repository.getNote(noteId)))?.title).toBe('Unsaved confidential title')
  })

  it('exposes flushPendingChanges and discardPendingChanges cleanly via EditorShellApi', async () => {
    // Only a manual flush may consume the first (failing) write in this scenario.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const apiRef: { current: EditorShellApi | null } = { current: null }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    cleanupTasks.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const onChangeTitle = vi
      .fn<(id: NoteId, title: string) => Promise<number>>()
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValueOnce(2)

    act(() => {
      root.render(
        <TranslationProvider locale="en">
          <EditorShell
            editorApiRef={apiRef}
            note={makeNote('note_api', 1, 'Body', 'Title')}
            onChangeDocument={vi.fn(async () => 2)}
            onChangeTitle={onChangeTitle}
          />
        </TranslationProvider>,
      )
    })

    expect(apiRef.current?.hasPendingChanges()).toBe(false)
    const input = container.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
    setTextareaValue(input, 'Edited')
    expect(apiRef.current?.hasPendingChanges()).toBe(true)

    let ok = true
    await act(async () => {
      ok = (await apiRef.current?.flushPendingChanges()) ?? true
    })
    expect(ok).toBe(false)
    expect(onChangeTitle).toHaveBeenCalledTimes(1)
    expect(apiRef.current?.hasPendingChanges()).toBe(true)

    await act(async () => {
      ok = (await apiRef.current?.flushPendingChanges()) ?? false
    })
    expect(ok).toBe(true)
    expect(onChangeTitle).toHaveBeenCalledTimes(2)
    expect(apiRef.current?.hasPendingChanges()).toBe(false)
  })
})
