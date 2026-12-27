import { createDexieDatabase } from '@/local-store/dexie/dexie-db'
import { createDexieImagesStore } from '@/local-store/dexie/dexie-images-store'
import { createDexieNotesStore } from '@/local-store/dexie/dexie-notes-store'

export function openStores(databaseName?: string) {
  const database = createDexieDatabase(databaseName)

  return {
    notesStore: createDexieNotesStore({ database }),
    imagesStore: createDexieImagesStore({ database }),
  }
}
