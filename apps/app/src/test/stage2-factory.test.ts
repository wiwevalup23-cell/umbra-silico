// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import type { DexieImagesStore } from '@/local-store/dexie/dexie-images-store'
import type { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { imageIdSchema } from '@/shared/contracts'

afterEach(() => {
  vi.doUnmock('@tauri-apps/plugin-sql')
  vi.doUnmock('@tauri-apps/plugin-fs')
  vi.doUnmock('dexie')
  vi.resetModules()
})

it('opens a single browser database without loading the desktop plugins', async () => {
  vi.doMock('@tauri-apps/plugin-sql', () => { throw new Error('eager SQL plugin') })
  vi.doMock('@tauri-apps/plugin-fs', () => { throw new Error('eager FS plugin') })
  const { createLocalStores } = await import('@/local-store')
  const databaseName = crypto.randomUUID()
  const { notesStore, imagesStore } = await createLocalStores({ runtime: 'browser', databaseName })
  const db = (notesStore as DexieNotesStore).db
  try {
    expect((imagesStore as DexieImagesStore).db).toBe(db)
    expect(db.name).toBe(databaseName)
    await notesStore.setSyncState('test', 'ok')
    expect(await notesStore.getSyncState('test')).toBe('ok')
    expect(await imagesStore.listImageRecoveryEntries()).toEqual([])
  } finally {
    await db.delete()
  }
})

it('opens one desktop connection and initializes it without importing Dexie', async () => {
  vi.doMock('dexie', () => { throw new Error('eager Dexie') })
  const connection = {
    execute: vi.fn(async () => ({ rowsAffected: 0 })),
    select: vi.fn(async (query: string) => query.startsWith('pragma')
      ? ['parent_folder_id', 'properties', 'search_text', 'recovery'].map((name) => ({ name }))
      : []),
  }
  const load = vi.fn(async () => connection)
  vi.doMock('@tauri-apps/plugin-sql', () => ({ default: { load } }))
  const { createLocalStores } = await import('@/local-store')
  expect(load).not.toHaveBeenCalled()
  const { notesStore, imagesStore } = await createLocalStores({ runtime: 'tauri', databaseName: 'test.db' })
  expect(load).toHaveBeenCalledExactlyOnceWith('sqlite:test.db')
  expect(connection.execute).toHaveBeenCalled()
  connection.select.mockClear()
  await notesStore.listNotes()
  await imagesStore.getImageMeta(imageIdSchema.parse('sample'))
  expect(connection.select.mock.calls.map(([sql]) => sql)).toEqual([
    expect.stringContaining('from notes'), expect.stringContaining('from images'),
  ])
})

it('reports a desktop load failure without silently opening a different database', async () => {
  vi.doMock('@tauri-apps/plugin-sql', () => ({
    default: { load: vi.fn().mockRejectedValue(new Error('unavailable')) },
  }))
  const { createLocalNotesStore } = await import('@/local-store')
  await expect(createLocalNotesStore({ runtime: 'tauri' })).rejects.toThrow('unavailable')
})
