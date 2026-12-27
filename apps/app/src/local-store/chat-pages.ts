import {
  chatLogNodeName,
  chatMessagesPerPage,
  type DocumentNode,
  type NoteDocument,
} from '@/shared/contracts'

/** A page belongs to one note. Its identity is stable across retained revisions. */
export type ChatPageRow = { id: string; noteId: string; data: string }

type Source =
  | { id: string; document: string | null; isLocked?: number }
  | { noteId: string; payload: string }

type Manifest = {
  chatPages: 1
  ids: string[]
  // Multiple chunks can refer to the same legacy chatLog. The skeleton keeps
  // each container's original attributes, sibling nodes and empty logs.
  slots: number[]
  skeleton: NoteDocument
  checksum: string
}

function corrupt(): never {
  throw new Error('Missing or corrupt chat page data.')
}

function owner(row: Source): string {
  return 'payload' in row ? row.noteId : row.id
}

function raw(row: Source): string | null {
  return 'payload' in row ? row.payload : row.isLocked ? null : row.document
}

/** Read only the snapshot slot, never arbitrary user-supplied object properties. */
function open<T extends Source>(row: T, json: string) {
  if ('payload' in row) {
    const payload = JSON.parse(json)
    const note = payload?.note
    if (note?.isLocked !== false || note.id !== row.noteId) return null
    return {
      document: note.document as unknown,
      replace(document: unknown): T {
        note.document = document
        return { ...row, payload: JSON.stringify(payload) }
      },
    }
  }

  return {
    document: JSON.parse(json) as unknown,
    replace(document: unknown): T {
      return { ...row, document: JSON.stringify(document) }
    },
  }
}

// An accidental-corruption check usable inside an IndexedDB transaction.
// WebCrypto is asynchronous, so SHA-256 addressing happens before the write.
function checksum(data: string) {
  let sum = 2166136261
  for (let i = 0; i < data.length; i++) {
    sum = Math.imul(sum ^ data.charCodeAt(i), 16777619)
  }
  return (sum >>> 0).toString(16)
}

function manifestChecksum(id: string, { ids, slots, skeleton }: Omit<Manifest, 'checksum'>) {
  return checksum(JSON.stringify([id, ids, slots, skeleton]))
}

async function makePage(noteId: string, data: string): Promise<ChatPageRow> {
  const bytes = new TextEncoder().encode(JSON.stringify(noteId) + data)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  const hash = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
  return { id: `${hash}.${checksum(data)}`, noteId, data }
}

function isChatLog(node: { type: string }): node is DocumentNode {
  return node.type === chatLogNodeName
}

function inlineDocument(value: unknown): NoteDocument | null {
  const doc = value as Partial<NoteDocument> | null
  if (doc?.schemaVersion !== 1 || doc.editor !== 'tiptap' || doc.content?.type !== 'doc' ||
      !Array.isArray(doc.content.content)) return null
  return doc as NoteDocument
}

/**
 * All changes are local to freshly parsed values. The caller must commit the
 * returned row, new page records, and ownership links in one transaction.
 * Clients without Web Crypto retain the readable inline representation.
 */
export async function packChatRow<T extends Source>(row: T): Promise<{ row: T; pages: ChatPageRow[] }> {
  const json = raw(row)
  if (!json || !json.includes('"chatLog"') || !globalThis.crypto?.subtle) {
    return { row, pages: [] }
  }
  const source = open(row, json)
  const skeleton = inlineDocument(source?.document)
  if (!source || !skeleton) return { row, pages: [] }

  const noteId = owner(row)
  const slots: number[] = []
  const pending: Promise<ChatPageRow>[] = []
  skeleton.content.content!.forEach((node, slot) => {
    if (!isChatLog(node) || !node.content?.length) return
    for (let i = 0; i < node.content.length; i += chatMessagesPerPage) {
      slots.push(slot)
      pending.push(makePage(noteId, JSON.stringify(node.content.slice(i, i + chatMessagesPerPage))))
    }
    node.content = []
  })
  if (!pending.length) return { row, pages: [] }
  const chunks = await Promise.all(pending)
  const ids = chunks.map((page) => page.id)
  const manifest = { chatPages: 1 as const, ids, slots, skeleton }
  const packed = source.replace({ ...manifest, checksum: manifestChecksum(noteId, manifest) })
  return { row: packed, pages: [...new Map(chunks.map((page) => [page.id, page])).values()] }
}

/** Reuse physical pages when the history entry really snapshots the current row. */
export async function packChatPair<N extends Extract<Source, { id: string }>, O extends Extract<Source, { noteId: string }>>(
  note: N,
  op: O,
): Promise<{ note: N; op: O; pages: ChatPageRow[] }> {
  const packed = await packChatRow(note)
  if (packed.pages.length && note.id === op.noteId && packed.row.document) {
    const snapshot = open(op, op.payload)
    if (snapshot && JSON.stringify(snapshot.document) === note.document) {
      return {
        note: packed.row,
        op: snapshot.replace(JSON.parse(packed.row.document)),
        pages: packed.pages,
      }
    }
  }
  const history = await packChatRow(op)
  const records = [...packed.pages, ...history.pages]
  return {
    note: packed.row,
    op: history.row,
    pages: [...new Map(records.map((page) => [page.id, page])).values()],
  }
}

function readManifest<T extends Source>(row: T) {
  const json = raw(row)
  if (!json?.includes('"chatPages"')) return null
  const source = open(row, json)
  if (!source || !source.document || typeof source.document !== 'object' ||
      !('chatPages' in source.document)) return null
  const manifest = source.document as Manifest
  const { slots, ids, skeleton } = manifest
  if (manifest.chatPages !== 1 || !Array.isArray(ids) || !ids.length ||
      !Array.isArray(slots) || ids.length !== slots.length || !inlineDocument(skeleton) ||
      manifest.checksum !== manifestChecksum(owner(row), manifest)) corrupt()
  for (let i = 0; i < slots.length; i++) {
    const node = skeleton.content.content![slots[i]]
    if (typeof ids[i] !== 'string' || !Number.isInteger(slots[i]) || !node ||
        !isChatLog(node) || !Array.isArray(node.content) || node.content.length !== 0) corrupt()
  }
  return { ...source, manifest }
}

/** Ordered logical references. The same physical record may occur more than once. */
export function chatPageIds(row: Source): string[] {
  return readManifest(row)?.manifest.ids ?? []
}

function readContent(noteId: string, id: string, page: ChatPageRow | undefined) {
  if (!page || page.id !== id || page.noteId !== noteId || typeof page.data !== 'string' ||
      !id.endsWith(`.${checksum(page.data)}`)) corrupt()
  const content = JSON.parse(page.data) as DocumentNode['content']
  if (!Array.isArray(content) || !content.length || content.length > chatMessagesPerPage) corrupt()
  return content
}

/** Restore inline rows before mapping to the public note, backup or sync contracts. */
export function hydrateChatRow<T extends Source>(row: T, pages: ReadonlyMap<string, ChatPageRow>): T {
  const source = readManifest(row)
  if (!source) return row
  const { skeleton, slots, ids } = source.manifest
  ids.forEach((id, i) => {
    const node = skeleton.content.content![slots[i]] as DocumentNode
    node.content!.push(...readContent(owner(row), id, pages.get(id)))
  })
  return source.replace(skeleton)
}

export function hydrateChatPage(row: Source, index: number, page: ChatPageRow): DocumentNode {
  const manifest = readManifest(row)?.manifest
  if (!manifest || !Number.isInteger(index) || index < 0 || index >= manifest.ids.length) corrupt()
  const { skeleton, slots, ids } = manifest
  return {
    ...skeleton.content.content![slots[index]],
    content: readContent(owner(row), ids[index], page),
  }
}

/** Same logical page numbering before and after the optional storage migration. */
export function inlineChatPage(row: Source, index: number): DocumentNode | null {
  const json = raw(row)
  if (!json || !Number.isInteger(index) || index < 0) return null
  const doc = inlineDocument(open(row, json)?.document)
  for (const node of doc?.content.content ?? []) {
    if (!isChatLog(node) || !node.content?.length) continue
    const count = Math.ceil(node.content.length / chatMessagesPerPage)
    if (index < count) {
      const start = index * chatMessagesPerPage
      return { ...node, content: node.content.slice(start, start + chatMessagesPerPage) }
    }
    index -= count
  }
  return null
}
