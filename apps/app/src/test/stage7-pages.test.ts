import { describe, expect, it } from 'vitest'
import { createChatDocumentFromMessages, parseChatMessages } from '@/chat'
import {
  chatPageIds,
  chatTail,
  hydrateChatPage,
  hydrateChatRow,
  inlineChatPage,
  packChatPair,
  packChatRow,
  type ChatPageRow,
} from '@/local-store/chat-pages'
import {
  chatMessagesPerPage,
  createChatDocument,
  emptyDocumentV1,
  type DocumentNode,
  type NoteDocument,
} from '@/shared/contracts'

function sample(count: number) {
  return createChatDocumentFromMessages(
    Array.from({ length: count }, (_, i) => ({
      id: `m-${i}`,
      createdAt: '2026-12-28T01:00:00.000Z',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: `Сообщение 📷 ${i}` }] },
        { type: 'imageBlock', attrs: { imageId: `img-${i}` } },
      ],
    })),
  )
}

function note(document: NoteDocument, id = 'chat-1') {
  return { id, document: JSON.stringify(document), isLocked: 0 as const }
}

function operation(document: NoteDocument) {
  return {
    noteId: 'chat-1',
    payload: JSON.stringify({
      note: { id: 'chat-1', document, localRevision: 3, isLocked: false },
      extra: { other: 7 },
    }),
  }
}

function index(pages: ChatPageRow[]) {
  return new Map(pages.map((page) => [page.id, page]))
}

describe('chat page persistence', () => {
  it('shares old pages across versions and hydrates both row formats exactly', async () => {
    const document = sample(201)
    const row = note(document)
    const op = operation(document)
    const packed = await packChatRow(row)
    const history = await packChatRow(op)
    const next = await packChatRow(note(sample(202)))
    const ids = chatPageIds(packed.row)
    expect(ids).toHaveLength(3)
    expect(chatPageIds(history.row)).toEqual(ids)
    expect(chatPageIds(next.row).slice(0, 2)).toEqual(ids.slice(0, 2))
    expect(chatPageIds(next.row)[2]).not.toBe(ids[2])
    expect(packed.row.document).not.toContain('Сообщение')
    expect(history.row.payload).not.toContain('Сообщение')
    expect(packed.row.document.length).toBeLessThan(row.document.length / 5)
    expect(hydrateChatRow(packed.row, index(packed.pages))).toEqual(row)
    expect(hydrateChatRow(history.row, index(packed.pages))).toEqual(op)
    expect((await packChatRow(packed.row)).row).toEqual(packed.row)
    const second = hydrateChatPage(packed.row, 1, index(packed.pages).get(ids[1])!)
    expect(second).toEqual(document.content.content![1])
    expect(inlineChatPage(row, 1)).toEqual(second)
    expect(inlineChatPage(row, -1)).toBeNull()
    expect(inlineChatPage(row, 3)).toBeNull()
  })

  it('shares equal note and outbox pages but preserves divergent snapshots', async () => {
    const row = note(sample(102))
    for (const count of [102, 103]) {
      const op = operation(sample(count))
      const pair = await packChatPair(row, op)
      expect(pair.pages).toHaveLength(count === 102 ? 2 : 3)
      expect(hydrateChatRow(pair.note, index(pair.pages))).toEqual(row)
      expect(hydrateChatRow(pair.op, index(pair.pages))).toEqual(op)
    }
  })

  it('round trips a mixed legacy document without changing message ids or node boundaries', async () => {
    const document = sample(215)
    const logs = document.content.content as DocumentNode[]
    const long = { type: 'chatLog', attrs: { custom: 'legacy' }, content: logs.flatMap((log) => log.content!) }
    document.content.content = [
      { type: 'paragraph' }, long, { type: 'chatLog' }, { type: 'chatLog', content: [] },
    ]
    const row = note(document)
    const { row: packed, pages } = await packChatRow(row)
    expect(pages).toHaveLength(3)
    const ids = chatPageIds(packed)
    expect(ids.map((id, i) => {
      const part = hydrateChatPage(packed, i, index(pages).get(id)!)
      expect(part).toEqual(inlineChatPage(row, i))
      return part.content!.length
    })).toEqual([chatMessagesPerPage, chatMessagesPerPage, 15])
    const hydrated = hydrateChatRow(packed, index(pages))
    expect(hydrated).toEqual(row)
    expect(parseChatMessages(JSON.parse(hydrated.document))).toEqual(parseChatMessages(document))
  })

  it('preserves order and repetition when two page bodies are identical', async () => {
    const document = sample(2)
    const nodes = document.content.content!
    nodes.push(nodes[0])
    const row = note(document)
    const packed = await packChatRow(row)
    expect(packed.pages).toHaveLength(1)
    expect(chatPageIds(packed.row)).toEqual([packed.pages[0].id, packed.pages[0].id])
    expect(hydrateChatRow(packed.row, index(packed.pages))).toEqual(row)
  })

  it('rejects missing, damaged, swapped and cross-note data without exposing content', async () => {
    const document = sample(101)
    const { row, pages } = await packChatRow(note(document))
    const other = await packChatRow(note(document, 'chat-2'))
    expect(chatPageIds(other.row)[0]).not.toBe(chatPageIds(row)[0])
    expect(() => hydrateChatRow(row, new Map())).toThrow(/chat page/i)
    expect(() => hydrateChatPage(row, 1, pages[0])).toThrow(/chat page/i)
    expect(() => hydrateChatPage(row, 0, { ...pages[0], noteId: 'chat-2' })).toThrow(/chat page/i)
    expect(() => hydrateChatPage(row, 0, {
      ...pages[0], data: pages[0].data.replace('Сообщение', 'подмена'),
    })).toThrow(/chat page/i)
    const swapped = JSON.parse(row.document)
    swapped.ids.reverse()
    expect(() => hydrateChatRow({ ...row, document: JSON.stringify(swapped) }, index(pages)))
      .toThrow(/chat page/i)
  })

  it('loads only the required tail and retains the author outside that window', async () => {
    const doc = sample(350)
    const first = (doc.content.content![0] as DocumentNode).content![0] as DocumentNode
    first.attrs = { ...first.attrs, side: 'other', senderName: 'Лена' }
    const row = note(doc)
    const packed = await packChatRow(row)
    const ids = chatPageIds(packed.row)
    const requests: string[][] = []
    const fetch = async (keys: string[]) => {
      requests.push(keys)
      return index(packed.pages.filter((page) => keys.includes(page.id)))
    }
    const expected = parseChatMessages(doc)
    for (const count of [50, 100, 151]) {
      const tail = await chatTail(packed.row, count, fetch)
      expect(tail?.total).toBe(350)
      expect(tail?.otherParticipant).toBe('Лена')
      expect(parseChatMessages(JSON.parse(tail!.row.document))).toEqual(expected.slice(-count))
    }
    expect(await chatTail(packed.row, 350, fetch)).toBeNull()
    expect(await chatTail(packed.row, Infinity, fetch)).toBeNull()
    expect(await chatTail(row, 1, fetch)).toBeNull()
    expect(requests).toEqual([ids.slice(-1), ids.slice(-2), ids.slice(-3)])
    const tampered = JSON.parse(packed.row.document)
    tampered.tail.sizes[0] = 90
    await expect(chatTail({ ...packed.row, document: JSON.stringify(tampered) }, 50, fetch))
      .rejects.toThrow(/chat page/i)
    await expect(chatTail(packed.row, 1, async () => new Map())).rejects.toThrow(/chat page/i)
    expect(hydrateChatRow(packed.row, index(packed.pages))).toEqual(row)
  })

  it('falls back to full hydration when a missing message ID depends on original offsets', async () => {
    const doc = sample(250)
    const first = (doc.content.content![0] as DocumentNode).content![0] as DocumentNode
    delete first.attrs!.id
    const packed = await packChatRow(note(doc))
    expect(await chatTail(packed.row, 100, async () => {
      throw new Error('Should not attempt a partial read')
    })).toBeNull()
    expect(hydrateChatRow(packed.row, index(packed.pages))).toEqual(note(doc))
  })

  it('leaves encrypted rows, empty chats, unrelated payloads and ordinary documents inline', async () => {
    for (const row of [
      { id: 'n', isLocked: 1, document: null, encryptedPayload: 'opaque' },
      { noteId: 'n', payload: JSON.stringify({ note: { isLocked: true, document: null } }) },
      { noteId: 'n', payload: JSON.stringify({ text: 'chatLog' }) },
      note(emptyDocumentV1),
      note(createChatDocument()),
    ]) {
      const packed = await packChatRow(row)
      expect(packed.pages).toEqual([])
      expect(chatPageIds(row)).toEqual([])
      expect(hydrateChatRow(row, new Map())).toBe(row)
      expect(inlineChatPage(row, 0)).toBeNull()
    }
  })
})
