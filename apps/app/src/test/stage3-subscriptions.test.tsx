import 'fake-indexeddb/auto'
import { act, StrictMode, Suspense, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AppWorkspace } from '@/app/App'
import { createDexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository/note-repository'
import { LiveQueryRegistry, StoreBackedLiveQuery } from '@/repository/live-query'
import { useAppUiStore, useOverlayStore } from '@/viewmodel'
import { useLiveQuery, useLiveQueryLoading, useOwnedLiveQuery } from '@/viewmodel/live-query-view-model'
import { RepositoryProvider } from '@/viewmodel/repository-provider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
  useAppUiStore.setState({ activeFolderId: undefined, activeNoteId: null })
  useOverlayStore.getState().close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return (node: ReactNode) => act(async () => { root.render(<StrictMode>{node}</StrictMode>) })
}

function fixture() {
  const registry = new LiveQueryRegistry()
  const reads = vi.fn(async (term: string) => [term])
  const create = vi.fn((term: string) => {
    const query = new StoreBackedLiveQuery<string[]>({
      tags: ['notes'], initialSnapshot: [], loadSnapshot: () => reads(term),
      onDispose: (value) => registry.unregister(value),
      onRetain: (value) => registry.register(value),
    })
    registry.register(query)
    return query
  })
  function Probe({ term }: { term: string }) {
    const query = useOwnedLiveQuery(() => create(term), [term])
    const notes = useLiveQuery(query)
    const loading = useLiveQueryLoading(query)
    return <output>{loading ? 'loading' : notes.join()}</output>
  }
  return { registry, reads, create, Probe }
}

it('refreshes only the committed search and releases every registration after StrictMode unmount', async () => {
  const { registry, reads, Probe } = fixture()
  const render = mount()
  const sizes: number[] = []
  for (const term of ['first', 'next', 'final']) {
    await render(<Probe term={term} />)
    expect(document.querySelector('output')?.textContent).toBe(term)
    sizes.push(registry.size)
  }
  reads.mockClear()
  await act(async () => registry.invalidate(['notes']))
  const liveReads = reads.mock.calls.flat()
  await render(null)
  reads.mockClear()
  await registry.refreshAll()
  expect({ sizes, liveReads, left: registry.size, after: reads.mock.calls.flat() }).toEqual({
    sizes: [1, 1, 1], liveReads: ['final'], left: 0, after: [],
  })
})

it('does not start a read for an abandoned Suspense render', async () => {
  const { registry, create, Probe } = fixture()
  const render = mount()
  const wait = new Promise<never>(() => {})
  function Pause(): never { throw wait }
  await render(<Suspense fallback="waiting"><Probe term="abandoned" /><Pause /></Suspense>)
  await render(null)
  expect(create).not.toHaveBeenCalled()
  expect(registry.size).toBe(0)
})

it('keeps one workspace list, adding a global query only while a filtered switcher needs it', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addEventListener() {}, removeEventListener() {},
  }))
  const store = createDexieNotesStore({ databaseName: crypto.randomUUID() })
  cleanups.push(() => store.db.delete())
  const repository = new DefaultNoteRepository({ localStore: store, userId: 'local', deviceId: 'test' })
  const startup = vi.spyOn(repository, 'firstVisibleNoteId')
  const lists = vi.spyOn(repository, 'liveNoteList')
  const registrations = vi.spyOn(LiveQueryRegistry.prototype, 'register')
  const render = mount()
  await render(<RepositoryProvider repository={repository}><AppWorkspace /></RepositoryProvider>)
  // List ownership starts when the optional index read finishes. Wait for
  // the actual Dexie promises, including a possible StrictMode teardown.
  expect(startup).toHaveBeenCalled()
  await act(async () => { await Promise.all(startup.mock.results.map(result => result.value)) })
  expect(lists).toHaveBeenCalled()
  const registry = registrations.mock.contexts[0]
  if (!(registry instanceof LiveQueryRegistry)) throw new Error('Workspace did not register queries')
  const listReads = async () => {
    const refreshes = lists.mock.results.map(({ value }) => vi.spyOn(value, 'refresh').mockClear())
    await act(async () => { await registry.invalidate(['notes']) })
    return refreshes.reduce((sum, refresh) => sum + refresh.mock.calls.length, 0)
  }
  const counts = [await listReads()]
  const actions = useOverlayStore.getState()
  await act(async () => actions.open({ kind: 'quickSwitcher' }))
  counts.push(await listReads())
  await act(async () => actions.close())
  await act(async () => useAppUiStore.getState().setActiveFolder(null))
  counts.push(await listReads())
  await act(async () => actions.open({ kind: 'quickSwitcher' }))
  counts.push(await listReads())
  await act(async () => actions.close())
  counts.push(await listReads())
  await render(null)
  counts.push(await listReads())
  expect(counts).toEqual([1, 1, 1, 2, 1, 0])
})

it('skips signatures of results that lost ownership before they arrived', async () => {
  const reads: Array<(value: string[]) => void> = []
  const signature = vi.fn((value: string[]) => JSON.stringify(value))
  const query = new StoreBackedLiveQuery<string[]>({
    tags: ['notes'], initialSnapshot: [], signature,
    loadSnapshot: () => new Promise((resolve) => { reads.push(resolve) }),
  })
  const newer = query.refresh()
  reads[1](['current'])
  await newer
  signature.mockClear()
  reads[0](['stale'])
  await Promise.resolve()
  const pending = query.refresh()
  query.dispose()
  reads[2](['disposed'])
  await pending
  expect(signature).not.toHaveBeenCalled()
  expect(query.getSnapshot()).toEqual(['current'])
})
