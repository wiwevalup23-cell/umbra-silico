import 'fake-indexeddb/auto'
import { StrictMode, act, useContext, useEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AppWorkspace } from '@/app/App'
import { AppProviders } from '@/app/providers'
import { createUnavailableNoteRepository } from '@/repository/note-repository'
import { createDraftLocalNote, deviceIdSchema, noteIdSchema, userIdSchema, type NoteId } from '@/shared/contracts'
import { useActiveNoteViewModel, useWorkspaceStartup } from '@/viewmodel'
import { useAppUiStore } from '@/viewmodel/app-ui-store'
import { createStaticLiveQuery } from '@/viewmodel/live-query-view-model'
import { StartupSelectionContext } from '@/viewmodel/repository-context'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

const boot = vi.hoisted(() => vi.fn())
const chunk = vi.hoisted(() => {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
})
vi.mock('@/ui/editor', async () => {
  await chunk.wait
  return { EditorShell: () => <div data-test-editor="" /> }
})
vi.mock('@/repository', () => ({ createRepositories: boot }))
vi.mock('@/sync/supabase/supabase-config', () => ({ readSiliconSupabaseConfig: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const id = noteIdSchema.parse('selected')
const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
  useAppUiStore.setState({ activeNoteId: null, activeFolderId: undefined })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  boot.mockReset()
})

async function mount(node: ReactNode, mobile = false) {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup.push(() => {
    act(() => root.unmount())
    host.remove()
  })
  await act(async () => { root.render(node) })
  return host
}

function readSelection() {
  const received = vi.fn<(id: NoteId | null) => void>()
  function Probe() {
    const selection = useContext(StartupSelectionContext)
    useEffect(() => { void selection?.then(received) }, [selection])
    return null
  }
  return { received, Probe }
}

it.each([true, false])('selects once without waiting for code or reading a document (preload=%s)', async preloadEditor => {
  const hint = vi.fn(async () => ({ id, preloadEditor }))
  const legacy = vi.fn(async () => null)
  const read = vi.fn()
  const load = vi.fn(() => new Promise<void>(() => undefined))
  boot.mockResolvedValue({
    noteRepository: { firstVisibleNoteHint: hint, firstVisibleNoteId: legacy, getNote: read, liveWorkspaceNote: read },
    imageRepository: { purgeExpiredImages: async () => 0 },
  })
  const { received, Probe } = readSelection()
  await mount(<AppProviders preloadEditor={load}><Probe /></AppProviders>)
  expect(received).toHaveBeenCalledWith(id)
  expect(hint).toHaveBeenCalledTimes(1)
  expect(legacy).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(load).toHaveBeenCalledTimes(preloadEditor ? 1 : 0)
})

it('keeps the selected id when the optional preload fails and accepts the old index API', async () => {
  const load = vi.fn(async () => { throw new Error('Offline') })
  const old = vi.fn(async () => id)
  for (const repository of [
    { firstVisibleNoteHint: async () => ({ id, preloadEditor: true }) },
    { firstVisibleNoteId: old },
  ]) {
    boot.mockResolvedValue({ noteRepository: repository, imageRepository: { purgeExpiredImages: async () => 0 } })
    const { received, Probe } = readSelection()
    await mount(<AppProviders preloadEditor={load}><Probe /></AppProviders>)
    expect(received).toHaveBeenCalledWith(id)
  }
  expect(load).toHaveBeenCalledTimes(1)
  expect(old).toHaveBeenCalledTimes(1)
})

it('defers the decorative player while probing the library and restores it for a genuinely empty library', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const repository = createUnavailableNoteRepository()
  let finish!: (result: null) => void
  const selection = new Promise<null>(resolve => { finish = resolve })
  const host = await mount(
    <RepositoryProvider repository={repository} startupSelection={selection}><AppWorkspace /></RepositoryProvider>,
  )
  expect(host.querySelector('.sn-note-list-shell')).toBeTruthy()
  expect(host.querySelector('.sn-empty-player')).toBeNull()
  expect(host.querySelector('img[src*="player-warm-cut"]')).toBeNull()
  await act(async () => { finish(null) })
  expect(host.querySelector('.sn-empty-player')).toBeTruthy()
  expect(host.querySelector('.sn-empty-actions button:enabled')).toBeTruthy()
})

it('defers the empty-library editor hint past first paint and cancels it on disposal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
  const request = vi.fn(() => 37)
  const cancel = vi.fn()
  vi.stubGlobal('requestIdleCallback', request)
  vi.stubGlobal('cancelIdleCallback', cancel)
  const repository = createUnavailableNoteRepository()
  const host = await mount(
    <RepositoryProvider repository={repository} startupSelection={Promise.resolve(null)}>
      <AppWorkspace />
    </RepositoryProvider>,
  )
  expect(host.querySelector('.sn-empty-player')).toBeTruthy()
  act(() => { vi.advanceTimersByTime(350) })
  expect(request).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(request).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledWith(expect.any(Function), { timeout: 1200 })
  cleanup.pop()!()
  expect(cancel).toHaveBeenCalledWith(37)
})

it('starts the visible mobile library immediately even when the initial document never arrives', async () => {
  const repository = createUnavailableNoteRepository()
  const list = vi.spyOn(repository, 'liveNoteList')
  repository.liveWorkspaceNote = () => ({ ...createStaticLiveQuery(null), getIsLoading: () => true })
  useAppUiStore.getState().setActiveNote(id)
  const host = await mount(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>, true)
  expect(host.querySelector('.sn-note-list-shell')).toBeTruthy()
  expect(host.querySelector('.sn-empty-player')).toBeNull()
  expect(host.querySelector('.sn-editor-panel')?.getAttribute('aria-busy')).toBe('true')
  expect(host.querySelector('.sn-editor-loading .sn-editor-paper-sheet')).toBeTruthy()
  expect(host.querySelector('.sn-editor-loading [contenteditable]')).toBeNull()
  expect(host.querySelector('.sn-editor-loading [role=status]')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
})

it('waits for the desktop surface to commit before starting a full library query', async () => {
  // Control the fallback deadline, including during slow test-module imports.
  // Browser frames and the release of the pending chunk remain independent.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const repository = createUnavailableNoteRepository()
  const note = createDraftLocalNote({
    id, userId: userIdSchema.parse('test'), deviceId: deviceIdSchema.parse('device'),
    now: '2026-12-30T01:20:00.000Z', title: 'Real editor',
  })
  repository.liveWorkspaceNote = () => createStaticLiveQuery(note)
  const ready = vi.fn()
  const list = repository.liveNoteList
  repository.liveNoteList = () => {
    ready(!!document.querySelector('[data-test-editor]'))
    return list()
  }
  useAppUiStore.getState().setActiveNote(id)
  await mount(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>)
  try {
    await act(async () => { await new Promise<number>(resolve => requestAnimationFrame(resolve)) })
    act(() => { vi.advanceTimersByTime(299) })
    expect(ready).not.toHaveBeenCalled()
  } finally {
    await act(async () => { chunk.release(); await vi.dynamicImportSettled() })
  }
  await act(async () => { await new Promise<number>(resolve => requestAnimationFrame(resolve)) })
  expect(ready).toHaveBeenCalledWith(true)
  expect(ready).toHaveBeenCalledTimes(1)
})

it('N4b discards a late startup hint as soon as search begins, before debounce', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let resolve!: (id: NoteId) => void
  const selection = new Promise<NoteId>(done => { resolve = done })
  const repository = createUnavailableNoteRepository()
  const open = vi.fn(() => createStaticLiveQuery(null))
  repository.liveWorkspaceNote = open
  const host = await mount(
    <RepositoryProvider repository={repository} startupSelection={selection}><AppWorkspace /></RepositoryProvider>,
  )
  const search = host.querySelector<HTMLInputElement>('.sn-note-list-shell input[type="search"]')!
  search.focus()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'chosen')
    search.dispatchEvent(new Event('input', { bubbles: true }))
    resolve(id)
    await selection
  })
  expect(open).not.toHaveBeenCalled()
  expect(useAppUiStore.getState().activeNoteId).toBeNull()
  expect(document.activeElement).toBe(search)
  expect(search.value).toBe('chosen')
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
  expect(open).not.toHaveBeenCalled()
})

it('N1 cancels startup fallback timers and readiness frames on StrictMode unmount', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
  const repository = createUnavailableNoteRepository()
  const note = createDraftLocalNote({
    id, userId: userIdSchema.parse('test'), deviceId: deviceIdSchema.parse('device'),
    now: '2026-12-30T01:20:00.000Z', title: 'Ready',
  })
  repository.liveWorkspaceNote = () => createStaticLiveQuery(note)
  function Probe() {
    const active = useActiveNoteViewModel()
    const { opening, onSurfaceReady } = useWorkspaceStartup(active, true)
    useEffect(() => {
      if (opening && active.note) return onSurfaceReady()
    }, [opening, active.note, onSurfaceReady])
    return null
  }
  let release!: (id: NoteId) => void
  const selection = new Promise<NoteId>(resolve => { release = resolve })
  const baseline = vi.getTimerCount()
  await mount(<StrictMode><RepositoryProvider repository={repository} startupSelection={selection}>
    <Probe />
  </RepositoryProvider></StrictMode>)
  expect(vi.getTimerCount()).toBeGreaterThan(baseline)
  await act(async () => { release(id); await selection })
  expect(useAppUiStore.getState().activeNoteId).toBe(id)
  expect(vi.getTimerCount()).toBeGreaterThanOrEqual(baseline + 2)
  cleanup.pop()!()
  expect(vi.getTimerCount()).toBe(baseline)
})
