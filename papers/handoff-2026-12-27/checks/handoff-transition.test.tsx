// Temporary regression fixture for Umbra Silico 4ea7f6b. Run in a disposable copy.
import 'fake-indexeddb/auto'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from '@tiptap/core'
import { expect, it, vi } from 'vitest'
import { AppWorkspace } from '@/app/App'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

async function waitForUi(ready: () => boolean) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (ready()) return
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  }
  throw new Error('Timed out waiting for the editor or the transition decision')
}

it('keeps the active draft if the title changes while the body flush is in flight', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // jsdom has no layout engine. ProseMirror reads range geometry on focus.
  const missingRects = !Range.prototype.getClientRects
  const missingBounds = !Range.prototype.getBoundingClientRect
  if (missingRects) Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true, value: () => [],
  })
  if (missingBounds) Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true, value: () => new DOMRect(),
  })
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }))
  const store = new DexieNotesStore({ databaseName: 'handoff-' + crypto.randomUUID() })
  const repository = new DefaultNoteRepository({
    localStore: store, userId: 'fixture-user', deviceId: 'fixture-device',
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let resume!: () => void
  const pause = new Promise<void>((resolve) => { resume = resolve })
  try {
    const a = await repository.createNote({ title: 'Alpha note' })
    const b = await repository.createNote({ title: 'Beta note' })
    useAppUiStore.getState().setActiveNote(a)
    act(() => {
      root.render(
        <RepositoryProvider repository={repository}>
          <TranslationProvider locale="en"><AppWorkspace /></TranslationProvider>
        </RepositoryProvider>,
      )
    })
    const title = () => container.querySelector<HTMLTextAreaElement>('#sn-editor-title')
    const body = () => container.querySelector<HTMLElement & { editor: Editor }>('.sn-tiptap-prosemirror')
    const beta = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.sn-note-card'))
      .find((button) => button.textContent?.includes('Beta note'))
    const dialog = () => container.querySelector('#sn-unsaved-dialog-heading')
    await waitForUi(() => Boolean(body()?.editor && title()?.value === 'Alpha note' && beta()))
    let bodyStarted = false
    let blockedWrites = 0
    const update = repository.updateNote.bind(repository)
    vi.spyOn(repository, 'updateNote').mockImplementation(async (id, patch) => {
      if (id === a && patch.document) {
        bodyStarted = true
        await pause
      }
      if (id === a && patch.title === 'Late title') {
        blockedWrites++
        throw new Error('Synthetic title write failure')
      }
      return update(id, patch)
    })
    act(() => { body()!.editor.commands.setContent('<p>Latest body</p>') })
    await act(async () => { beta()!.click() })
    expect(bodyStarted).toBe(true)
    expect(useAppUiStore.getState().activeNoteId).toBe(a)
    const input = title()!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Late title')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(input.value).toBe('Late title')
    await act(async () => { resume(); await pause })
    await waitForUi(() => Boolean(dialog()) || (useAppUiStore.getState().activeNoteId === b && title()?.value === 'Beta note'))
    expect({
      titleWriteFailed: blockedWrites > 0,
      stayedOnAlpha: useAppUiStore.getState().activeNoteId === a,
      visibleTitle: title()?.value,
      showsChoice: Boolean(dialog()),
    }).toEqual({
      titleWriteFailed: true, stayedOnAlpha: true, visibleTitle: 'Late title', showsChoice: true,
    })
  } finally {
    resume()
    await act(async () => { root.unmount() })
    container.remove()
    useAppUiStore.setState({ activeNoteId: null })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    if (missingRects) Reflect.deleteProperty(Range.prototype, 'getClientRects')
    if (missingBounds) Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    await store.db.delete()
  }
}, 15000)
