import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App, AppWorkspace } from '@/app/App'
import { createUnavailableNoteRepository } from '@/repository/note-repository'
import { createDraftLocalNote, deviceIdSchema, noteIdSchema, userIdSchema } from '@/shared/contracts'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { createStaticLiveQuery } from '@/viewmodel/live-query-view-model'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Hold only the preloader, like a boot request still in flight at unmount.
const boot = vi.hoisted(() => vi.fn())
vi.mock('@/app/providers', () => ({
  AppProviders: ({ preloadEditor }: { preloadEditor: () => Promise<void> }) => {
    boot(preloadEditor)
    return null
  },
}))

afterEach(() => {
  vi.doUnmock('@/ui/editor')
  vi.unstubAllGlobals()
  useAppUiStore.setState({ activeNoteId: null, activeFolderId: undefined })
  boot.mockReset()
})

it('N1 never publishes an unmounted root’s prepared editor into the next workspace', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const first = createRoot(document.createElement('div'))
  act(() => first.render(<StrictMode><App /></StrictMode>))
  const preload = boot.mock.calls.at(-1)![0] as () => Promise<void>
  act(() => first.unmount())
  vi.doMock('@/ui/editor', () => ({ EditorShell: () => <div data-editor="stale" /> }))
  await preload()
  // Model a separate module graph without reloading React or the application.
  vi.doMock('@/ui/editor', () => ({ EditorShell: () => <div data-editor="current" /> }))
  const id = noteIdSchema.parse('fresh-root')
  const note = createDraftLocalNote({
    id, userId: userIdSchema.parse('test'), deviceId: deviceIdSchema.parse('device'),
    now: '2026-12-30T01:20:00.000Z', title: 'Fresh',
  })
  const repository = createUnavailableNoteRepository()
  repository.liveWorkspaceNote = () => createStaticLiveQuery(note)
  useAppUiStore.getState().setActiveNote(id)
  const host = document.createElement('div')
  document.body.append(host)
  const next = createRoot(host)
  try {
    await act(async () => { next.render(
      <RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>,
    ) })
    await act(async () => { await vi.dynamicImportSettled() })
    expect(host.querySelector('[data-editor]')?.getAttribute('data-editor')).toBe('current')
  } finally {
    await act(async () => { next.unmount() })
    host.remove()
  }
})
