// @vitest-environment node
import { expect, it } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { identity, openLibrary } from './stage4-harness'

it('matches literal Cyrillic substrings, tags and wildcard characters in SQLite', async () => {
  const db = await openLibrary('SQLite')
  try {
    const repo = new DefaultNoteRepository({ ...identity, localStore: db.store })
    const id = await repo.createNote({
      title: 'СОЛНЦЕ',
      properties: { tags: ['ПУТЕШЕСТВИЕ'], markers: [], kind: 'standard', status: 'none' },
      document: {
        schemaVersion: 1, editor: 'tiptap',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [
          { type: 'text', text: 'начало '.repeat(70) + 'ЗВЁЗДЫ 42%_!' },
        ] }] },
      },
    })
    await repo.createNote({ title: 'Звезды 42 процента' })
    for (const term of ['олНЦ', 'вЁзД', 'ТеШеС', '42%_', '%_!']) {
      expect(await db.store.searchNoteIds(term)).toEqual([id])
    }
    expect(await db.store.searchNoteIds('%_?')).toEqual([])
  } finally {
    await db.close()
  }
})
