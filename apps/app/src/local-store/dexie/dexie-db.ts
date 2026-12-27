import Dexie, { type EntityTable, type Table } from 'dexie'
import type { ChatPageRow } from '@/local-store/chat-pages'
import type { PageReference } from '@/local-store/dexie/dexie-chat-pages'
import {
  upgradeProjections,
  type ListProjection,
  type SearchProjection,
  type HistoryProjection,
} from '@/local-store/dexie/dexie-projections'
import type {
  StoredAutomationEventRow,
  StoredCryptoProfileRow,
  StoredFolderRow,
  StoredImageBlobRow,
  StoredImageMetaRow,
  StoredNoteRow,
  StoredSyncOperationRow,
  StoredSyncStateRow,
} from '@/local-store/contracts'

export type SiliconDexieDatabase = Dexie & {
  noteList: EntityTable<ListProjection, 'id'>
  noteSearch: EntityTable<SearchProjection, 'id'>
  opHistory: EntityTable<HistoryProjection, 'opId'>
  chatPages: EntityTable<ChatPageRow, 'id'>
  chatRefs: EntityTable<PageReference, 'owner'>
  notes: EntityTable<StoredNoteRow, 'id'>
  folders: EntityTable<StoredFolderRow, 'id'>
  noteOps: EntityTable<StoredSyncOperationRow, 'opId'>
  syncState: EntityTable<StoredSyncStateRow, 'key'>
  cryptoProfiles: EntityTable<StoredCryptoProfileRow, 'userId'>
  automationEvents: EntityTable<StoredAutomationEventRow, 'id'>
  images: EntityTable<StoredImageMetaRow, 'id'>
  // Primary key is the compound [imageId+tier] declared in the schema string.
  imageBlobs: Table<StoredImageBlobRow, [string, string]>
}

export function createDexieDatabase(name = 'silicon-nostalgia'): SiliconDexieDatabase {
  const db = new Dexie(name) as SiliconDexieDatabase

  db.version(1).stores({
    notes:
      'id, userId, updatedAt, deletedAt, isLocked, syncStatus, remoteRevision',
    noteOps: 'opId, noteId, userId, status, createdAt',
    syncState: 'key',
    cryptoProfiles: 'userId',
    automationEvents: 'id, userId, noteId, eventType, createdAt, deliveredAt',
  })

  db.version(2).stores({
    notes:
      'id, userId, updatedAt, deletedAt, parentFolderId, isLocked, syncStatus, remoteRevision',
    folders: 'id, userId, parentFolderId, deletedAt, updatedAt',
    noteOps: 'opId, noteId, userId, status, createdAt',
    syncState: 'key',
    cryptoProfiles: 'userId',
    automationEvents: 'id, userId, noteId, eventType, createdAt, deliveredAt',
  })

  db.version(3).stores({
    notes:
      'id, userId, updatedAt, deletedAt, parentFolderId, isLocked, syncStatus, remoteRevision',
    folders: 'id, userId, parentFolderId, deletedAt, updatedAt',
    noteOps: 'opId, noteId, userId, status, createdAt',
    syncState: 'key',
    cryptoProfiles: 'userId',
    automationEvents: 'id, userId, noteId, eventType, createdAt, deliveredAt',
    images: 'id, noteId, deletedAt, createdAt',
    imageBlobs: '[imageId+tier], imageId',
  })

  db.version(4).stores({
    noteList: 'id, parentFolderId',
    noteSearch: 'id',
    opHistory: 'opId, noteId',
  }).upgrade(upgradeProjections)

  // Existing rows stay readable inline until an explicit migration or next write.
  db.version(5).stores({
    chatPages: 'id, noteId',
    chatRefs: 'owner, noteId, *ids',
  })

  return db
}
