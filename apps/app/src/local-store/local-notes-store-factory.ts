import type { LocalImagesStore, LocalNotesStore } from '@/local-store/contracts'

export type LocalStoreRuntime = 'browser' | 'tauri'

export type LocalNotesStoreFactoryOptions = {
  runtime: LocalStoreRuntime
  databaseName?: string
}

export type LocalStores = {
  notesStore: LocalNotesStore
  imagesStore: LocalImagesStore
}

// Notes and images share one database connection (SQLite) or one Dexie
// instance (browser); this factory is the single place that wires that up.
export async function createLocalStores(
  options: LocalNotesStoreFactoryOptions,
): Promise<LocalStores> {
  const adapter = options.runtime === 'tauri'
    ? await import('./sqlite/tauri-stores')
    : await import('./dexie/browser-stores')
  return adapter.openStores(options.databaseName)
}

export async function createLocalNotesStore(
  options: LocalNotesStoreFactoryOptions,
): Promise<LocalNotesStore> {
  const { notesStore } = await createLocalStores(options)
  return notesStore
}
