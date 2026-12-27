// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { assertOperation } from '@/local-store/serialization'
import { engines, identity, openLibrary } from './stage4-harness'

describe.each(engines)('%s history projections', (engine) => {
  it('lists only metadata, reads one selected snapshot and checks its owner', async () => {
    const { store, close } = await openLibrary(engine)
    try {
      const repo = new DefaultNoteRepository({ ...identity, localStore: store })
      const a = await repo.createNote({ title: 'первая' })
      const b = await repo.createNote({ title: 'вторая' })
      await repo.updateNote(a, { title: 'правка' })
      const full = vi.spyOn(store, 'listNoteOps')
      const get = vi.spyOn(store, 'getNote')
      const one = vi.spyOn(store, 'getNoteOp')
      const versions = await repo.listNoteVersions(a)
      expect(get).not.toHaveBeenCalled()
      expect(versions.map(v => [v.title, v.isCurrent])).toEqual([['правка',true], ['первая',false]])
      expect(await store.getNoteOp(b, versions[1].opId)).toBeNull()
      one.mockClear()
      await repo.restoreNoteVersion(a, versions[1].opId)
      expect(one).toHaveBeenCalledExactlyOnceWith(a, versions[1].opId)
      expect(full).not.toHaveBeenCalled()
      expect((await store.getNote(a))?.title).toBe('первая')
    } finally { await close() }
  })

  it('isolates operation payloads and rejects malformed JSON without partial persistence', async () => {
    const { store, close } = await openLibrary(engine)
    try {
      const repo = new DefaultNoteRepository({ ...identity, localStore: store })
      const id = await repo.createNote()
      const [op] = await store.listNoteOps(id)
      const payload = { nested: [{ value: 42 }] }
      const copy = assertOperation({ ...op, payload })
      payload.nested[0].value = 24
      expect(copy.payload).toEqual({ nested: [{ value: 42 }] })
      for (const value of [Infinity, NaN, undefined, () => 1, 3n]) {
        expect(() => assertOperation({ ...op, payload: { bad: [value] } } as typeof op)).toThrow()
      }
      expect(() => assertOperation({ ...op, attemptCount: -1 })).toThrow()
    } finally { await close() }
  })
})
