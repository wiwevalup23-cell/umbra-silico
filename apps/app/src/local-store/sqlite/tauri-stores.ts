import { createTauriFsBlobStore } from '@/local-store/fs/tauri-fs-blob-store'
import { createSqliteImagesStore } from '@/local-store/sqlite/sqlite-images-store'
import {
  createSqliteNotesStore,
  initializeSqliteNotesStore,
} from '@/local-store/sqlite/sqlite-notes-store'
import { loadTauriSqliteDatabase } from '@/local-store/sqlite/tauri-sqlite-driver'

export async function openStores(databaseName?: string) {
  const db = await loadTauriSqliteDatabase(
    databaseName ? `sqlite:${databaseName}` : undefined,
  )
  await initializeSqliteNotesStore(db)

  return {
    notesStore: createSqliteNotesStore(db),
    imagesStore: createSqliteImagesStore(db, createTauriFsBlobStore()),
  }
}
