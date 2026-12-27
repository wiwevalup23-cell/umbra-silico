import { useCallback, useMemo, useRef } from 'react'
import {
  appendChatMessage,
  createChatFeed,
  removeChatMessage,
  setChatMessagePinned,
  updateChatMessage,
} from '@/chat'
import {
  imageBlockNodeName,
  isChatDocument,
  type ChatMessage,
  type ChatMessageContent,
  type ChatMessageSide,
  type NoteDetail,
  type NoteDocument,
  type NoteId,
} from '@/shared/contracts'
import type { ChatFeed, ChatWindow } from '@/shared/contracts/chat'
import { useNoteRepository } from '@/viewmodel/repository-hooks'

export type ChatImageMessageInput = {
  imageId: string
  width: number
  height: number
}

export type ChatMessageAuthorInput = {
  side: ChatMessageSide
  senderName?: string | null
}

export type ChatViewModel = {
  isChatNote: boolean
  readonly feed: ChatFeed
  readonly messages: ChatMessage[]
  deleteMessage(messageId: string): Promise<void>
  editMessage(messageId: string, content: ChatMessageContent): Promise<void>
  sendImageMessage(
    image: ChatImageMessageInput,
    author?: ChatMessageAuthorInput,
  ): Promise<void>
  sendMessage(
    content: ChatMessageContent,
    author?: ChatMessageAuthorInput,
  ): Promise<void>
  setMessagePinned(messageId: string, pinned: boolean): Promise<void>
}

// The result is the note's new revision, which the chat feed has no use for.
type UpdateDocumentFn = (noteId: NoteId, document: NoteDocument) => Promise<unknown>

export function useChatViewModel(
  note: (NoteDetail & { chatWindow?: ChatWindow }) | null,
  updateDocument: UpdateDocumentFn,
): ChatViewModel {
  const repository = useNoteRepository()
  // The properties flag is authoritative; the structural check keeps a chat
  // note out of the block editor even if its kind was lost, because the block
  // editor would drop the unknown chat nodes and wipe the feed on autosave.
  const chatNote =
    note && !note.isLocked && (note.properties?.kind === 'chat' || isChatDocument(note.document))
      ? note
      : null
  const chatNoteId = chatNote?.id ?? null
  const chatDocument = chatNote?.document ?? null

  const chatWindow = chatNote?.chatWindow
  const feed = useMemo<ChatFeed>(() => {
    if (!chatDocument) return { length: 0, otherParticipant: null, readFrom: () => [] }
    const local = createChatFeed(chatDocument)
    if (!chatWindow || chatWindow.total <= local.length) return local
    const offset = chatWindow.total - local.length
    return {
      length: chatWindow.total,
      window: { loaded: local.length, loadMore: chatWindow.loadMore },
      otherParticipant: chatWindow.otherParticipant,
      readFrom: (start) => local.readFrom(Math.max(0, start - offset)),
    }
  }, [chatDocument, chatWindow])

  // Commands are serialized and always re-read the note before mutating, so
  // two rapid sends cannot both build on the same stale document.
  const queueRef = useRef<Promise<void>>(Promise.resolve())

  const mutateDocument = useCallback(
    (mutate: (document: NoteDocument) => NoteDocument): Promise<void> => {
      const noteId = chatNoteId

      if (!noteId) {
        return Promise.resolve()
      }

      const task = queueRef.current.then(async () => {
        const fresh = await repository.getNote(noteId)

        if (!fresh || fresh.isLocked) {
          return
        }

        const next = mutate(fresh.document)
        if (next !== fresh.document) await updateDocument(noteId, next)
      })

      queueRef.current = task.catch(() => undefined)
      return task
    },
    [chatNoteId, repository, updateDocument],
  )

  const sendMessage = useCallback(
    (
      content: ChatMessageContent,
      author: ChatMessageAuthorInput = { side: 'self' },
    ) =>
      mutateDocument((document) =>
        appendChatMessage(document, {
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          content,
          side: author.side,
          senderName: author.senderName,
        }),
      ),
    [mutateDocument],
  )

  const sendImageMessage = useCallback(
    (image: ChatImageMessageInput, author?: ChatMessageAuthorInput) =>
      sendMessage(
        [
          {
            type: imageBlockNodeName,
            attrs: {
              imageId: image.imageId,
              naturalWidth: image.width,
              naturalHeight: image.height,
            },
          },
        ],
        author,
      ),
    [sendMessage],
  )

  const editMessage = useCallback(
    (messageId: string, content: ChatMessageContent) =>
      mutateDocument((document) =>
        updateChatMessage(document, messageId, {
          content,
          editedAt: new Date().toISOString(),
        }),
      ),
    [mutateDocument],
  )

  const deleteMessage = useCallback(
    (messageId: string) => mutateDocument((document) => removeChatMessage(document, messageId)),
    [mutateDocument],
  )

  const setMessagePinned = useCallback(
    (messageId: string, pinned: boolean) =>
      mutateDocument((document) =>
        setChatMessagePinned(
          document,
          messageId,
          pinned ? new Date().toISOString() : null,
        ),
      ),
    [mutateDocument],
  )

  return {
    isChatNote: chatNote !== null,
    feed,
    // Compatibility view of loaded messages. Mutations always re-read the full note.
    get messages() { return feed.readFrom(0) },
    deleteMessage,
    editMessage,
    sendImageMessage,
    sendMessage,
    setMessagePinned,
  }
}
