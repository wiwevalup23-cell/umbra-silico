import {
  chatLogNodeName,
  chatMessagesPerPage,
  chatMessageNodeName,
  type ChatFeed,
  type ChatMessage,
  type ChatMessageContent,
  type ChatMessageSide,
} from '@/shared/contracts/chat'
import type { DocumentNode, NoteDocument, TextNode } from '@/shared/contracts/document'

// Pure message algebra over the note document. No React, no stores, no other
// layers: every function takes a document and returns a new document, so the
// ViewModel can ride the existing updateNote/image-GC/sync pipeline.

type AnyNode = DocumentNode | TextNode

export type AppendChatMessageInput = {
  id: string
  createdAt: string
  content: ChatMessageContent
  side?: ChatMessageSide
  senderName?: string | null
}

export type UpdateChatMessagePatch = {
  content: ChatMessageContent
  editedAt: string
}

function isDocumentNode(node: AnyNode): node is DocumentNode {
  return node.type !== 'text'
}

function readStringAttr(node: DocumentNode, key: string): string | null {
  const value = node.attrs?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readMessageSide(node: DocumentNode): ChatMessageSide {
  return readStringAttr(node, 'side') === 'other' ? 'other' : 'self'
}

function isChatLog(node: AnyNode): node is DocumentNode {
  return isDocumentNode(node) && node.type === chatLogNodeName
}

function normalizeMessageContent(content: ChatMessageContent): ChatMessageContent {
  return content.length > 0 ? content : [{ type: 'paragraph' }]
}

function createChatMessageNode(input: AppendChatMessageInput): DocumentNode {
  return {
    type: chatMessageNodeName,
    attrs: {
      id: input.id,
      createdAt: input.createdAt,
      side: input.side ?? 'self',
      ...(input.senderName ? { senderName: input.senderName } : {}),
    },
    content: normalizeMessageContent(input.content),
  }
}

export function createChatDocumentFromMessages(
  messages: AppendChatMessageInput[],
): NoteDocument {
  const pages: DocumentNode[] = []

  for (let start = 0; start < messages.length; start += chatMessagesPerPage) {
    pages.push({
      type: chatLogNodeName,
      attrs: { page: pages.length },
      content: messages
        .slice(start, start + chatMessagesPerPage)
        .map(createChatMessageNode),
    })
  }

  return {
    schemaVersion: 1,
    editor: 'tiptap',
    content: {
      type: 'doc',
      content:
        pages.length > 0
          ? pages
          : [{ type: chatLogNodeName, attrs: { page: 0 }, content: [] }],
    },
  }
}

function isMessage(node: AnyNode): node is DocumentNode {
  return isDocumentNode(node) && node.type === chatMessageNodeName
}

function readMessage(node: DocumentNode, pageIndex: number, messageIndex: number): ChatMessage {
  // Use the original document offsets for malformed or hand-edited legacy nodes.
  return {
    id: readStringAttr(node, 'id') ?? `${chatMessageNodeName}-${pageIndex}-${messageIndex}`,
    createdAt: readStringAttr(node, 'createdAt') ?? '',
    editedAt: readStringAttr(node, 'editedAt'),
    pinnedAt: readStringAttr(node, 'pinnedAt'),
    side: readMessageSide(node),
    senderName: readStringAttr(node, 'senderName'),
    content: node.content ?? [],
  }
}

export function parseChatMessages(document: NoteDocument): ChatMessage[] {
  const messages: ChatMessage[] = []
  document.content.content?.forEach((log, pageIndex) => {
    if (!isChatLog(log)) return
    log.content?.forEach((node, i) => {
      if (isMessage(node)) messages.push(readMessage(node, pageIndex, i))
    })
  })
  return messages
}

/**
 * Opening the feed only needs the latest window. Count real message nodes
 * (including legacy logs with stray blocks), but defer their content, dates
 * and display fields until visible or explicitly requested by a filter.
 */
export function createChatFeed(document: NoteDocument): ChatFeed {
  const logs: { log: DocumentNode; pageIndex: number; start: number; end: number }[] = []
  const counts = new Map<string, number>()
  let length = 0
  document.content.content?.forEach((log, pageIndex) => {
    if (!isChatLog(log)) return
    const start = length
    for (const node of log.content ?? []) {
      if (!isMessage(node)) continue
      length++
      if (node.attrs?.side !== 'other') continue
      const name = readStringAttr(node, 'senderName')
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    if (length > start) logs.push({ log, pageIndex, start, end: length })
  })

  let otherParticipant: string | null = null
  let high = 0
  for (const [name, count] of counts) {
    if (count > high) {
      high = count
      otherParticipant = name
    }
  }

  // The cache belongs to this snapshot only. When an earlier page is shown,
  // already visible bubbles keep their object identity and keyboard focus.
  const cache = new Map<number, ChatMessage>()
  return {
    length,
    otherParticipant,
    readFrom(start) {
      const messages: ChatMessage[] = []
      for (const page of logs) {
        if (page.end <= start) continue
        let offset = page.start
        page.log.content?.forEach((node, i) => {
          if (!isMessage(node)) return
          const index = offset++
          if (index < start) return
          let message = cache.get(index)
          if (!message) {
            message = readMessage(node, page.pageIndex, i)
            cache.set(index, message)
          }
          messages.push(message)
        })
      }
      return messages
    },
  }
}

function changeFirstMessage(
  document: NoteDocument,
  transform: (node: DocumentNode) => DocumentNode | null,
): NoteDocument {
  const root = document.content.content ?? []
  for (const [index, log] of root.entries()) {
    if (!isChatLog(log) || !log.content) continue
    for (let i = 0; i < log.content.length; i++) {
      const child = log.content[i]
      if (!isMessage(child)) continue
      const next = transform(child)
      if (next === child) continue
      const content = log.content.slice()
      if (next) content[i] = next
      else content.splice(i, 1)
      const pages = root.slice()
      pages[index] = { ...log, content }
      return { ...document, content: { ...document.content, content: pages } }
    }
  }
  return document
}

export function appendChatMessage(
  document: NoteDocument,
  input: AppendChatMessageInput,
): NoteDocument {
  const rootChildren = document.content.content ?? []
  const newMessage = createChatMessageNode(input)
  const lastLogIndex = rootChildren.findLastIndex(isChatLog)

  // Chat pages keep message algebra bounded and establish a migration-safe
  // seam for moving pages into their own persistence records later. Legacy
  // documents with one unpaged chatLog remain fully readable.
  if (lastLogIndex < 0) {
    return {
      ...document,
      content: {
        ...document.content,
        content: [
          ...rootChildren,
          { type: chatLogNodeName, attrs: { page: 0 }, content: [newMessage] },
        ],
      },
    }
  }

  const lastLog = rootChildren[lastLogIndex] as DocumentNode
  let messageCount = 0
  for (const node of lastLog.content ?? []) {
    if (isMessage(node) && ++messageCount >= chatMessagesPerPage) break
  }

  if (messageCount >= chatMessagesPerPage) {
    const pageCount = rootChildren.filter(isChatLog).length

    return {
      ...document,
      content: {
        ...document.content,
        content: [
          ...rootChildren,
          {
            type: chatLogNodeName,
            attrs: { page: pageCount },
            content: [newMessage],
          },
        ],
      },
    }
  }

  return {
    ...document,
    content: {
      ...document.content,
      content: rootChildren.map((node, index) =>
        index === lastLogIndex
          ? { ...lastLog, content: [...(lastLog.content ?? []), newMessage] }
          : node,
      ),
    },
  }
}

export function updateChatMessage(
  document: NoteDocument,
  messageId: string,
  patch: UpdateChatMessagePatch,
): NoteDocument {
  return changeFirstMessage(document, (node) =>
    readStringAttr(node, 'id') === messageId
      ? {
          ...node,
          attrs: { ...node.attrs, editedAt: patch.editedAt },
          content: normalizeMessageContent(patch.content),
        }
      : node,
  )
}

export function removeChatMessage(document: NoteDocument, messageId: string): NoteDocument {
  return changeFirstMessage(document, (node) =>
    readStringAttr(node, 'id') === messageId ? null : node,
  )
}

export function setChatMessagePinned(
  document: NoteDocument,
  messageId: string,
  pinnedAt: string | null,
): NoteDocument {
  return changeFirstMessage(document, (node) => {
    if (readStringAttr(node, 'id') !== messageId) {
      return node
    }

    const attrs = { ...node.attrs }

    if (pinnedAt) {
      attrs.pinnedAt = pinnedAt
    } else {
      delete attrs.pinnedAt
    }

    return { ...node, attrs }
  })
}
