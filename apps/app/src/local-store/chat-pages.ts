import type { StoredNoteRow } from '@/local-store/contracts'
import {
  assertOperation, noteToRow, noteToRowWithDocument, operationToRow,
  rowToNote, rowToNoteWithDocument,
} from '@/local-store/serialization'
import {
  chatLogNodeName,
  chatMessageNodeName,
  chatMessagesPerPage,
  type DocumentNode,
  type NoteDocument,
  type LocalNote,
  type SyncOperation,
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
  tail?: { sizes: number[]; otherParticipant: string | null }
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

function manifestChecksum(id: string, { ids, slots, skeleton, tail }: Omit<Manifest, 'checksum'>) {
  // Manifests written before tail indexes were added have no fifth field.
  return checksum(JSON.stringify(tail ? [id, ids, slots, skeleton, tail] : [id, ids, slots, skeleton]))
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

// Position-derived legacy message ids must never change because older pages
// were skipped. Mixed documents also retain their complete original shape.
function tailIndex(document: NoteDocument): Manifest['tail'] {
  const sizes: number[] = []
  const names = new Map<string, number>()
  const ids = new Set<string>()
  for (const log of document.content.content ?? []) {
    if (!isChatLog(log)) return undefined
    const nodes = log.content ?? []
    for (const message of nodes) {
      if (message.type !== chatMessageNodeName || !('attrs' in message)) return undefined
      const { id, side, senderName } = message.attrs ?? {}
      if (typeof id !== 'string' || !id || ids.has(id)) return undefined
      ids.add(id)
      if (side === 'other' && typeof senderName === 'string' && senderName) {
        names.set(senderName, (names.get(senderName) ?? 0) + 1)
      }
    }
    for (let i = 0; i < nodes.length; i += chatMessagesPerPage) {
      sizes.push(Math.min(chatMessagesPerPage, nodes.length - i))
    }
  }
  let otherParticipant: string | null = null
  let high = 0
  for (const [name, count] of names) {
    if (count > high) {
      high = count
      otherParticipant = name
    }
  }
  return { sizes, otherParticipant }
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

  const packed = await packDocument(owner(row), skeleton)
  if (!packed) return { row, pages: [] }
  return { row: source.replace(packed.manifest), pages: packed.pages }
}

// Only pass a private copy. This turns its chat containers into a skeleton.
async function packDocument(noteId: string, skeleton: NoteDocument) {
  const tail = tailIndex(skeleton)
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
  if (!pending.length) return null
  const chunks = await Promise.all(pending)
  const ids = chunks.map((page) => page.id)
  const manifest = { chatPages: 1 as const, ids, slots, skeleton, tail }
  return {
    manifest: { ...manifest, checksum: manifestChecksum(noteId, manifest) },
    pages: [...new Map(chunks.map((page) => [page.id, page])).values()],
  }
}

type Snapshot = { note?: { id?: unknown; isLocked?: unknown; document?: unknown } } | null

/** The repository shares the exact document object with its outbox snapshot.
 * Validate and copy it once, then pack that private copy for both owners. */
export async function packStoredPair(note: LocalNote, op: SyncOperation) {
  const original = (op.payload as Snapshot)?.note
  const checked = assertOperation(op)
  const copy = (checked.payload as Snapshot)?.note
  if (!note.isLocked && globalThis.crypto?.subtle && op.noteId === note.id &&
      original?.document === note.document && copy?.id === note.id && copy.isLocked === false &&
      note.document.content.content?.some(node => isChatLog(node) && node.content?.length)) {
    const document = inlineDocument(copy.document)
    if (document) {
      // Capture all caller-owned fields, including search text, before yielding.
      const row = noteToRowWithDocument(note, null)
      const packed = await packDocument(note.id, document)
      if (packed) {
        row.document = JSON.stringify(packed.manifest)
        copy.document = packed.manifest
        return { note: row, op: operationToRow(checked), pages: packed.pages }
      }
    }
  }
  return packChatPair(noteToRow(note), operationToRow(checked))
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
  if (manifest.tail !== undefined) {
    const tail = manifest.tail
    if (!tail || !Array.isArray(tail.sizes) || tail.sizes.length !== ids.length ||
        tail.sizes.some((n) => !Number.isInteger(n) || n <= 0 || n > chatMessagesPerPage) ||
        (tail.otherParticipant !== null && typeof tail.otherParticipant !== 'string')) corrupt()
  }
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

/**
 * Read-only workspace projection. Never write this partial snapshot into
 * notes, history or sync. All other consumers go through hydrateChatRow.
 */
export async function chatTail<T extends Extract<Source, { id: string }>>(
  row: T,
  limit: number,
  fetchPages: (ids: string[]) => Promise<Map<string, ChatPageRow>>,
): Promise<{ row: T; total: number; otherParticipant: string | null } | null> {
  if (!Number.isSafeInteger(limit) || limit < 1) return null
  const source = readManifest(row)
  if (!source?.manifest.tail) return null
  const { skeleton, slots, ids, tail } = source.manifest
  const total = tail.sizes.reduce((sum, size) => sum + size, 0)
  if (limit >= total) return null

  let first = ids.length
  let count = 0
  while (count < limit) count += tail.sizes[--first]
  const pages = await fetchPages(ids.slice(first))
  for (let i = first; i < ids.length; i++) {
    const node = skeleton.content.content![slots[i]] as DocumentNode
    const content = readContent(row.id, ids[i], pages.get(ids[i]))
    if (content.length !== tail.sizes[i]) corrupt()
    node.content!.push(...(i === first ? content.slice(count - limit) : content))
  }
  skeleton.content.content = skeleton.content.content!.slice(slots[first])
  return { row: source.replace(skeleton), total, otherParticipant: tail.otherParticipant }
}

/** Restore inline rows before mapping to the public note, backup or sync contracts. */
export function hydrateChatRow<T extends Source>(row: T, pages: ReadonlyMap<string, ChatPageRow>): T {
  const source = readManifest(row)
  if (!source) return row
  return source.replace(assemble(owner(row), source.manifest, pages))
}

function assemble(noteId: string, manifest: Manifest, pages: ReadonlyMap<string, ChatPageRow>) {
  const { skeleton, slots, ids } = manifest
  ids.forEach((id, i) => {
    const node = skeleton.content.content![slots[i]] as DocumentNode
    node.content!.push(...readContent(noteId, id, pages.get(id)))
  })
  return skeleton
}

/** Keep a hydrated document in memory all the way to schema validation. */
export async function readCompleteNote(
  row: StoredNoteRow,
  fetch: (ids: string[]) => Promise<Map<string, ChatPageRow>>,
) {
  const source = readManifest(row)
  if (!source) return rowToNote(row)
  const pages = await fetch(source.manifest.ids)
  return rowToNoteWithDocument(row, assemble(row.id, source.manifest, pages))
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
