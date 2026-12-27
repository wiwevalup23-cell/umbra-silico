// @vitest-environment node
/// <reference types="node" />
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DexieImagesStore } from '@/local-store/dexie/dexie-images-store'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { SqliteImagesStore } from '@/local-store/sqlite/sqlite-images-store'
import { SqliteNotesStore, initializeSqliteNotesStore } from '@/local-store/sqlite/sqlite-notes-store'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import { DefaultImageRepository } from '@/repository/image-repository'
import {
  createDraftLocalNote, deviceIdSchema, imageIdSchema, noteIdSchema, userIdSchema,
  type LocalImageMeta, type NoteId,
} from '@/shared/contracts'

const sqlite = process.getBuiltinModule('node:sqlite')
const userId = userIdSchema.parse('fixture')
const deviceId = deviceIdSchema.parse('local')
const now = '2026-01-01T00:00:00.000Z'
const encryption = { version: 1, algorithm: 'AES-GCM-256', payloadNonce: 'fixture',
  wrappedDek: 'fixture', wrapNonce: 'fixture' } as const
const info = { width: 20, height: 20, mimeType: 'image/png', byteSize: 3 }

function image(noteId: NoteId, suffix = 'a'): LocalImageMeta {
  return {
    id: imageIdSchema.parse(noteId + '_' + suffix), noteId, userId, deviceId,
    sourceFileName: null, ...info, createdAt: now, deletedAt: null, localRevision: 1,
    syncStatus: 'dirty', renditions: { original: info, thumb: info },
    isEncrypted: false, encryption: null,
  }
}

function database() {
  const db = new sqlite.DatabaseSync(':memory:')
  const bind = (values: SqlBindValue[]) =>
    Object.fromEntries(values.map((value, i) => ['$' + (i + 1), value]))
  const driver: SqlDatabase = {
    async execute(sql, values = []) {
      return { rowsAffected: Number(db.prepare(sql).run(bind(values)).changes) }
    },
    async select<T extends Record<string, unknown>>(sql: string, values: SqlBindValue[] = []) {
      return db.prepare(sql).all(bind(values)) as T[]
    },
  }
  return { db, driver }
}

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0)) await close()
})

async function fixture(kind: 'Dexie' | 'SQLite') {
  const storage = kind === 'SQLite' ? database() : null
  const files = new Map<string, Uint8Array>()
  const blobs = {
    async read(key: string) { return files.get(key) ?? null },
    async write(key: string, bytes: Uint8Array) { files.set(key, bytes) },
    async remove(key: string) { files.delete(key) },
    async move(from: string, to: string) {
      const bytes = files.get(from)
      if (bytes) files.set(to, bytes)
      files.delete(from)
    },
  }
  const dexie = storage ? null : new DexieNotesStore({ databaseName: crypto.randomUUID() })
  if (storage) {
    cleanup.push(() => storage.db.close())
    await initializeSqliteNotesStore(storage.driver)
  } else if (dexie) {
    cleanup.push(() => dexie.db.delete())
  }
  const notes = storage ? new SqliteNotesStore(storage.driver) : dexie!
  const images = storage
    ? new SqliteImagesStore(storage.driver, blobs)
    : new DexieImagesStore({ database: dexie!.db })
  const open = () => new DefaultImageRepository({
    localImagesStore: images, localNotesStore: notes, userId, deviceId,
    imageProcessor: { process: vi.fn() }, clock: () => '2026-02-01T00:00:00.000Z',
  })
  async function add(id: string, locked = false, trashed = false) {
    const noteId = noteIdSchema.parse(id)
    const plain = {
      ...createDraftLocalNote({ id: noteId, userId, deviceId, now, title: id }),
      deletedAt: trashed ? now : null,
    }
    await notes.putNote(locked ? {
      ...plain, title: null, preview: null, document: null, isLocked: true,
      encryptedPayload: 'fixture', encryption,
    } : plain)
    return noteId
  }
  async function stage(meta: LocalImageMeta, flipped = false) {
    await images.putImageMeta({ ...meta, isEncrypted: flipped, encryption: { original: encryption, thumb: encryption } })
    for (const tier of ['original', 'thumb'] as const) {
      await images.putImageBlob(meta.id, tier, new Blob(['old']))
      await images.putImageBlob(meta.id, `${tier}.staged`, new Blob(['new']))
    }
  }
  return { notes, images, files, storage, open, add, stage }
}

for (const kind of ['Dexie', 'SQLite'] as const) {
  describe.skipIf(kind === 'SQLite' && !sqlite)(kind + ' startup image recovery', () => {
    it('does not read lists, note bodies or individual attachments on a clean boot', async () => {
      const { notes, images, open, add, storage } = await fixture(kind)
      await open().recoverPendingImageOperations()
      for (let i = 0; i < 20; i++) {
        const meta = image(await add('n' + i, i % 2 === 0, i % 3 === 0))
        await images.putImageMeta(i % 2 ? meta : {
          ...meta, isEncrypted: true, encryption: { original: encryption, thumb: encryption },
        })
      }
      const reads = [
        vi.spyOn(notes, 'listNotes'), vi.spyOn(notes, 'listDeletedNotes'), vi.spyOn(notes, 'getNote'),
        vi.spyOn(images, 'listAllImagesForNote'), vi.spyOn(images, 'getImageBlob'),
        vi.spyOn(images, 'deleteImageBlob'), vi.spyOn(images, 'promoteStagedImageBlob'),
      ]
      const sql = storage && vi.spyOn(storage.driver, 'select')
      const bulk = vi.spyOn(IDBObjectStore.prototype, 'getAll')
      const keys = vi.spyOn(IDBObjectStore.prototype, 'getAllKeys')
      await open().recoverPendingImageOperations()
      for (const call of reads) expect(call).not.toHaveBeenCalled()
      if (sql) {
        expect(sql.mock.calls.length).toBeLessThanOrEqual(2)
        expect(sql.mock.calls.flat().join(' ')).not.toMatch(/document|encrypted_payload|preview/)
      } else {
        expect(bulk.mock.contexts).toEqual([expect.objectContaining({ name: 'images' })])
        expect(keys.mock.calls.length).toBeLessThanOrEqual(2)
      }
    })

    it('includes trash and deleted renditions, rolls back plain owners and retries only orphans', async () => {
      const { images, open, add, stage } = await fixture(kind)
      const plain = image(await add('plain', false, true))
      const locked = { ...image(await add('locked', true, true)), deletedAt: now }
      const lost = image(noteIdSchema.parse('purged'))
      await stage(plain)
      await stage(locked)
      await stage(lost)
      vi.spyOn(images, 'hardDeleteImage').mockRejectedValueOnce(new Error('disk busy'))
      await open().recoverPendingImageOperations()
      expect(await images.getImageMeta(plain.id)).toMatchObject({ isEncrypted: false, encryption: null })
      expect(await images.getImageBlob(plain.id, 'thumb.staged')).toBeNull()
      expect(await (await images.getImageBlob(plain.id, 'original'))?.text()).toBe('old')
      expect(await images.getImageMeta(locked.id)).toMatchObject({ isEncrypted: true, deletedAt: now })
      expect(await (await images.getImageBlob(locked.id, 'thumb'))?.text()).toBe('new')
      expect(await images.getImageMeta(lost.id)).not.toBeNull()
      await open().recoverPendingImageOperations()
      expect(await images.getImageMeta(lost.id)).toBeNull()
      expect(await images.getImageBlob(lost.id, 'original.staged')).toBeNull()
      expect(await open().purgeExpiredImages()).toBe(1)
      expect(await images.getImageMeta(locked.id)).toBeNull()
      expect(await images.getImageMeta(plain.id)).not.toBeNull()
    })

    it('validates the entire owner before promoting the first image', async () => {
      const { images, open, add, stage } = await fixture(kind)
      const first = image(await add('locked', true))
      const second = image(first.noteId, 'b')
      await stage(first)
      await stage(second)
      await images.deleteImageBlob(second.id, 'thumb.staged')
      await expect(open().recoverPendingImageOperations()).rejects.toThrow('missing')
      expect(await images.getImageMeta(first.id)).toMatchObject({ isEncrypted: false })
      expect(await (await images.getImageBlob(first.id, 'thumb'))?.text()).toBe('old')
      await images.putImageBlob(second.id, 'thumb.staged', new Blob(['new']))
      await open().recoverPendingImageOperations()
      expect(await images.getImageMeta(second.id)).toMatchObject({ isEncrypted: true, localRevision: 2 })
    })

    it('finishes an interrupted promotion exactly once even after metadata flipped', async () => {
      const { images, open, add, stage } = await fixture(kind)
      await open().recoverPendingImageOperations()
      const meta = image(await add('locked', true))
      await stage(meta)
      const promote = images.promoteStagedImageBlob.bind(images)
      const spy = vi.spyOn(images, 'promoteStagedImageBlob').mockImplementation(async (id, tier) => {
        if (tier === 'thumb') throw new Error('interrupted')
        await promote(id, tier)
      })
      await expect(open().recoverPendingImageOperations()).rejects.toThrow('interrupted')
      expect(await images.getImageMeta(meta.id)).toMatchObject({ isEncrypted: true, localRevision: 2 })
      spy.mockRestore()
      await open().recoverPendingImageOperations()
      expect(await (await images.getImageBlob(meta.id, 'thumb'))?.text()).toBe('new')
      expect(await images.getImageBlob(meta.id, 'thumb.staged')).toBeNull()
      const again = vi.spyOn(images, 'promoteStagedImageBlob')
      await open().recoverPendingImageOperations()
      expect(again).not.toHaveBeenCalled()
      expect(await images.getImageMeta(meta.id)).toMatchObject({ localRevision: 2 })
    })
  })
}

it.skipIf(!sqlite)('discovers SQLite files staged by the previous release before its first journal entry', async () => {
  const { images, files, open, add, storage } = await fixture('SQLite')
  const meta = image(await add('old', true))
  await images.putImageMeta({ ...meta, isEncrypted: true, encryption: { original: encryption, thumb: encryption } })
  for (let i = 0; i < 32; i++) {
    await images.putImageMeta({
      ...image(meta.noteId, 'old' + i), isEncrypted: true,
      encryption: { original: encryption, thumb: encryption },
    })
  }
  const writes = vi.spyOn(storage!.driver, 'execute')
  files.set(meta.id + '/thumb.staged.bin', new Uint8Array([1, 2]))
  await open().recoverPendingImageOperations()
  expect(files.get(meta.id + '/thumb.bin')).toEqual(new Uint8Array([1, 2]))
  expect(files.has(meta.id + '/thumb.staged.bin')).toBe(false)
  expect(writes.mock.calls.length).toBeLessThanOrEqual(3)
  writes.mockClear()
  await open().recoverPendingImageOperations()
  expect(writes).not.toHaveBeenCalled()
})
