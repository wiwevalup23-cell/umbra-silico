import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react'
import type {
  ChatMessage,
  ChatMessageContent,
  ChatMessageSide,
  ImageSourceResolver,
  NoteId,
  PlaintextLocalNote,
} from '@/shared/contracts'
import type { ChatFeed } from '@/shared/contracts/chat'
import { ImageSourceContext } from '@/ui/document'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { ChatComposer } from '@/ui/components/chat/ChatComposer'
import { ChatMessageBubble } from '@/ui/components/chat/ChatMessageBubble'
import { collectPlainText } from '@/ui/components/chat/chat-content-utils'
import type { Translator } from '@/shared/i18n'
import { useTranslation } from '@/ui/i18n/use-translation'

/** Just the lookup half of the translator, for module-level helpers. */
type Translate = Translator['t']

const visibleMessagesStep = 100
const MessageBubble = memo(ChatMessageBubble)

const dayLabelFormatter = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
})

function formatDayLabel(createdAt: string, now: Date, t: Translate): string {
  const date = new Date(createdAt)

  if (Number.isNaN(date.getTime())) {
    return t('chat.earlier')
  }

  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)

  if (dayDiff === 0) return t('chat.today')
  if (dayDiff === 1) return t('chat.yesterday')
  return dayLabelFormatter.format(date)
}

type ChatDayGroup = {
  key: string
  label: string
  messages: ChatMessage[]
}

function formatDayKey(createdAt: string): string {
  const date = new Date(createdAt)

  if (Number.isNaN(date.getTime())) {
    return 'unknown'
  }

  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}

function groupMessagesByDay(messages: ChatMessage[], now: Date, t: Translate): ChatDayGroup[] {
  const groups: ChatDayGroup[] = []
  const groupsByKey = new Map<string, ChatDayGroup>()

  for (const message of messages) {
    const key = formatDayKey(message.createdAt)
    const existingGroup = groupsByKey.get(key)

    if (existingGroup) {
      existingGroup.messages.push(message)
    } else {
      const group = { key, label: formatDayLabel(message.createdAt, now, t), messages: [message] }
      groupsByKey.set(key, group)
      groups.push(group)
    }
  }

  return groups
}

function normalizeTitle(title: string, t: Translate): string {
  return title.trim() || t('note.untitled')
}

type ChatAuthorPickerProps = {
  onChange: (side: ChatMessageSide) => void
  otherName: string
  value: ChatMessageSide
}

/**
 * Who the next message is attributed to. Collapsed into one control on the
 * composer row: the answer changes rarely, so a permanently expanded pair of
 * pills spent a whole row of the footer restating what the button says.
 */
function ChatAuthorPicker({ onChange, otherName, value }: ChatAuthorPickerProps) {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const [isOpen, setOpen] = useState(false)
  const selfName = t('chat.authorSelf')
  const currentName = value === 'self' ? selfName : otherName

  useEffect(() => {
    if (!isOpen) {
      return
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  function choose(side: ChatMessageSide) {
    onChange(side)
    setOpen(false)
  }

  return (
    <div className="sn-chat-author" ref={rootRef}>
      <button
        aria-expanded={isOpen}
        aria-haspopup="menu"
        aria-label={t('chat.authorPicker', { name: currentName })}
        className={`sn-squircle sn-squircle--32 sn-chat-control sn-chat-author__trigger${isOpen ? ' is-on' : ''}`}
        onClick={() => setOpen((open) => !open)}
        title={t('chat.authorPicker', { name: currentName })}
        type="button"
      >
        <UiIcon className="sn-icon" name="users" />
      </button>
      {isOpen ? (
        <div className="sn-chat-author__menu sn-menu" role="menu">
          <span className="sn-menu__group">{t('chat.writeAs')}</span>
          <button
            className="sn-menu-item"
            data-active={value === 'self'}
            onClick={() => choose('self')}
            role="menuitemradio"
            aria-checked={value === 'self'}
            type="button"
          >
            <span className="sn-menu-item__label">{selfName}</span>
            {value === 'self' ? <UiIcon className="sn-icon sn-icon--16" name="check" /> : null}
          </button>
          <button
            className="sn-menu-item"
            data-active={value === 'other'}
            onClick={() => choose('other')}
            role="menuitemradio"
            aria-checked={value === 'other'}
            type="button"
          >
            <span className="sn-menu-item__label">{otherName}</span>
            {value === 'other' ? <UiIcon className="sn-icon sn-icon--16" name="check" /> : null}
          </button>
        </div>
      ) : null}
    </div>
  )
}

type ChatShellProps = {
  hasRemote?: boolean
  imageResolver?: ImageSourceResolver | null
  imageSendError?: string | null
  isSendingImages?: boolean
  messages: ChatMessage[] | ChatFeed
  note: PlaintextLocalNote
  onChangeTitle: (noteId: NoteId, title: string) => Promise<unknown>
  onDeleteMessage: (messageId: string) => void
  onEditMessage: (messageId: string, content: ChatMessageContent) => void
  onDismissImageError?: (() => void) | null
  onImportTelegram?: (() => void) | null
  onRequestLock: (noteId: NoteId) => void
  onSendImages?: ((
    files: File[],
    author: { side: ChatMessageSide; senderName?: string | null },
  ) => void) | null
  onSendMessage: (
    content: ChatMessageContent,
    author: { side: ChatMessageSide; senderName?: string | null },
  ) => void
  onSetMessagePinned: (messageId: string, pinned: boolean) => void
}

export function ChatShell({
  hasRemote = false,
  imageResolver = null,
  imageSendError = null,
  isSendingImages = false,
  messages,
  note,
  onChangeTitle,
  onDeleteMessage,
  onDismissImageError = null,
  onEditMessage,
  onImportTelegram = null,
  onRequestLock,
  onSendImages = null,
  onSendMessage,
  onSetMessagePinned,
}: ChatShellProps) {
  const { t } = useTranslation()
  const feedRef = useRef<HTMLDivElement>(null)
  const toolsButtonRef = useRef<HTMLButtonElement>(null)
  const toolsPanelRef = useRef<HTMLDivElement>(null)
  const toolsPanelId = useId()
  const [titleDraft, setTitleDraft] = useState(note.title)
  const [isDragActive, setIsDragActive] = useState(false)
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [composeSide, setComposeSide] = useState<ChatMessageSide>('self')
  const [isToolsOpen, setToolsOpen] = useState(false)
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [pendingDayKey, setPendingDayKey] = useState<string | null>(null)
  const [visibleLimit, setVisibleLimit] = useState(visibleMessagesStep)
  const chatWindow = Array.isArray(messages) ? undefined : messages.window
  const [pending, setPending] = useState<{ limit: number; ready: boolean } | null>(null)
  const pendingToken = useRef<symbol | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const previousCountRef = useRef(messages.length)
  const previousScrollHeightRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    setPending(null)
    setLoadFailed(false)
    previousScrollHeightRef.current = null
    return () => { pendingToken.current = null }
  }, [note.id])

  // Renaming updates the input without cancelling a page fetch, search or edit.
  useEffect(() => {
    setTitleDraft(note.title)
  }, [note.id, note.title])

  useEffect(() => {
    setEditingMessageId(null)
    setComposeSide('self')
    setToolsOpen(false)
    setPinnedOnly(false)
    setPendingDayKey(null)
    setSearchQuery('')
    setVisibleLimit(visibleMessagesStep)
  }, [note.id])

  useEffect(() => {
    if (!isToolsOpen) {
      return
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node

      if (
        !toolsButtonRef.current?.contains(target) &&
        !toolsPanelRef.current?.contains(target)
      ) {
        setToolsOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setToolsOpen(false)
        toolsButtonRef.current?.focus()
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isToolsOpen])

  const normalizedSearchQuery = searchQuery.trim().toLocaleLowerCase()
  const isFiltering = pinnedOnly || normalizedSearchQuery.length > 0
  // The date picker and filters need the whole history. Normal reading only
  // requests the visible tail and does not group or format hidden messages.
  const fullHistory = useMemo(() => {
    if (!isToolsOpen && !isFiltering) return null
    return Array.isArray(messages) ? messages : messages.readFrom(0)
  }, [isFiltering, isToolsOpen, messages])
  const filteredMessages = useMemo(() => {
    if (!fullHistory) return []
    if (!isFiltering) return fullHistory
    return fullHistory.filter((message) => {
      if (pinnedOnly && !message.pinnedAt) return false
      return (
        normalizedSearchQuery.length === 0 ||
        collectPlainText(message.content).toLocaleLowerCase().includes(normalizedSearchQuery) ||
        message.senderName?.toLocaleLowerCase().includes(normalizedSearchQuery) === true
      )
    })
  }, [fullHistory, isFiltering, normalizedSearchQuery, pinnedOnly])
  const hiddenCount = isFiltering ? 0 : Math.max(0, messages.length - visibleLimit)
  const visibleMessages = useMemo(() => {
    if (isFiltering) return filteredMessages
    return Array.isArray(messages) ? messages.slice(hiddenCount) : messages.readFrom(hiddenCount)
  }, [filteredMessages, hiddenCount, isFiltering, messages])
  const groups = useMemo(
    () => groupMessagesByDay(visibleMessages, new Date(), t),
    [visibleMessages, t],
  )
  const allFilteredGroups = useMemo(() => {
    if (!isToolsOpen) return []
    if (!hiddenCount) return groups
    return groupMessagesByDay(filteredMessages, new Date(), t)
  }, [filteredMessages, groups, hiddenCount, isToolsOpen, t])
  const pinnedCount = useMemo(
    () => fullHistory?.reduce((count, message) => count + Number(!!message.pinnedAt), 0) ?? 0,
    [fullHistory],
  )
  const otherParticipantName = useMemo(() => {
    if (!Array.isArray(messages)) return messages.otherParticipant ?? t('chat.interlocutor')
    const counts = new Map<string, number>()
    for (const message of messages) {
      if (message.side === 'other' && message.senderName) {
        counts.set(message.senderName, (counts.get(message.senderName) ?? 0) + 1)
      }
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ??
      t('chat.interlocutor')
  }, [messages, t])
  const cancelEdit = useCallback(() => setEditingMessageId(null), [])
  const submitEdit = useCallback((messageId: string, content: ChatMessageContent) => {
    setEditingMessageId(null)
    onEditMessage(messageId, content)
  }, [onEditMessage])
  const composeAuthor = {
    side: composeSide,
    ...(composeSide === 'other' ? { senderName: otherParticipantName } : {}),
  }

  // Jump to the newest message on open and whenever one is appended; edits
  // and deletions must not yank the scroll position.
  useEffect(() => {
    const feed = feedRef.current

    if (feed && messages.length >= previousCountRef.current) {
      feed.scrollTop = feed.scrollHeight
    }

    previousCountRef.current = messages.length
  }, [messages.length, note.id])

  useLayoutEffect(() => {
    const feed = feedRef.current
    const previousScrollHeight = previousScrollHeightRef.current

    if (!feed || previousScrollHeight === null) {
      return
    }

    feed.scrollTop += feed.scrollHeight - previousScrollHeight
    previousScrollHeightRef.current = null
  }, [visibleLimit])

  useEffect(() => {
    if (!pendingDayKey) {
      return
    }

    const target = document.getElementById(`sn-chat-day-${pendingDayKey}`)

    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setPendingDayKey(null)
    }
  }, [groups, pendingDayKey])

  function commitTitle() {
    const nextTitle = normalizeTitle(titleDraft, t)
    setTitleDraft(nextTitle)

    if (nextTitle !== note.title) {
      void onChangeTitle(note.id, nextTitle)
    }
  }

  function handleFeedDrop(event: DragEvent<HTMLDivElement>) {
    setIsDragActive(false)

    if (!onSendImages) {
      return
    }

    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
      file.type.startsWith('image/'),
    )

    if (files.length === 0) {
      return
    }

    event.preventDefault()
    onSendImages(files, composeAuthor)
  }

  const reveal = useCallback((limit: number) => {
    if (limit === Infinity) {
      setToolsOpen(true)
    } else {
      previousScrollHeightRef.current = feedRef.current?.scrollHeight ?? null
      setVisibleLimit(limit)
    }
  }, [])

  // The request and the React subscription may settle in either order. Never
  // expose a date menu or search results from a partial document.
  useLayoutEffect(() => {
    if (!pending?.ready || !pendingToken.current) return
    if (chatWindow && chatWindow.loaded < pending.limit) return
    pendingToken.current = null
    setPending(null)
    reveal(pending.limit)
  }, [chatWindow, pending, reveal])

  function requestMessages(limit: number) {
    if (pendingToken.current) return
    setLoadFailed(false)
    if (!chatWindow || chatWindow.loaded >= limit) {
      reveal(limit)
      return
    }
    const token = Symbol()
    pendingToken.current = token
    setPending({ limit, ready: false })
    void chatWindow.loadMore(limit).then(
      () => {
        if (pendingToken.current === token) setPending({ limit, ready: true })
      },
      () => {
        if (pendingToken.current !== token) return
        pendingToken.current = null
        setPending(null)
        setLoadFailed(true)
      },
    )
  }

  return (
    <ImageSourceContext.Provider value={imageResolver}>
      <section aria-label="Chat" className="sn-chat-shell">
        <header className="sn-chat-titlebar">
          <button
            aria-controls={toolsPanelId}
            aria-expanded={isToolsOpen}
            aria-label={t('chat.tools')}
            className={`sn-squircle sn-squircle--36 sn-chat-titlebar__control sn-chat-titlebar__tools-trigger${isToolsOpen || isFiltering ? ' is-on' : ''}`}
            data-active={isFiltering}
            aria-busy={pending?.limit === Infinity}
            aria-disabled={!!pending}
            onClick={() => isToolsOpen ? setToolsOpen(false) : requestMessages(Infinity)}
            ref={toolsButtonRef}
            title={t('chat.tools')}
            type="button"
          >
            <UiIcon className="sn-icon" name="moreHorizontal" />
          </button>
          <span aria-hidden="true" className="sn-chat-titlebar__ridge" />
          <input
            aria-label={t('chat.title')}
            className="sn-chat-titlebar__title"
            onBlur={commitTitle}
            onChange={(event) => setTitleDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                // Blur owns the write, including keyboard confirmation.
                event.currentTarget.blur()
              }
            }}
            value={titleDraft}
          />
          <span aria-hidden="true" className="sn-chat-titlebar__ridge" />
          <button
            aria-label={t('chat.lock')}
            className="sn-squircle sn-squircle--36 sn-chat-titlebar__control sn-chat-titlebar__lock"
            onClick={() => onRequestLock(note.id)}
            title={t('chat.lock')}
            type="button"
          >
            <UiIcon className="sn-icon" name="lock" />
          </button>
          {isToolsOpen ? (
            <div
              aria-label={t('chat.tools')}
              className="sn-chat-tools"
              id={toolsPanelId}
              ref={toolsPanelRef}
              role="region"
            >
              <label className="sn-chat-tools__search sn-search">
                <UiIcon className="sn-icon sn-icon--16" name="search" />
                <span className="sn-visually-hidden">{t('chat.searchMessages')}</span>
                <input
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t('chat.searchMessages')}
                  type="search"
                  value={searchQuery}
                />
              </label>
              <button
                aria-pressed={pinnedOnly}
                className="sn-chat-tools__button sn-tool"
                data-active={pinnedOnly}
                disabled={pinnedCount === 0}
                onClick={() => setPinnedOnly((current) => !current)}
                type="button"
              >
                <UiIcon className="sn-icon" name="pin" />
                {t('chat.pinnedOnly')}
                {pinnedCount > 0 ? ` (${pinnedCount})` : ''}
              </button>
              <label className="sn-chat-tools__date sn-select">
                <span className="sn-visually-hidden">{t('chat.jumpToDate')}</span>
                <select
                  aria-label={t('chat.jumpToDate')}
                  disabled={allFilteredGroups.length === 0}
                  onChange={(event) => {
                    const dayKey = event.target.value

                    if (!dayKey) {
                      return
                    }

                    const firstMessageIndex = filteredMessages.findIndex(
                      (message) => formatDayKey(message.createdAt) === dayKey,
                    )

                    if (firstMessageIndex >= 0) {
                      const messagesFromTarget = filteredMessages.length - firstMessageIndex
                      setVisibleLimit((limit) => Math.max(limit, messagesFromTarget))
                      setPendingDayKey(dayKey)
                      setToolsOpen(false)
                    }
                  }}
                  value=""
                >
                  <option value="">{t('chat.jumpToDate')}</option>
                  {allFilteredGroups.map((group) => (
                    <option key={group.key} value={group.key}>
                      {group.label}
                    </option>
                  ))}
                </select>
              </label>
              {onImportTelegram ? (
                <button
                  className="sn-chat-tools__button sn-tool"
                  onClick={() => {
                    setToolsOpen(false)
                    onImportTelegram()
                  }}
                  type="button"
                >
                  <UiIcon className="sn-icon" name="arrowDown" />
                  {t('chat.import')}
                </button>
              ) : null}
              {isFiltering ? (
                <span aria-live="polite" className="sn-chat-tools__results">
                  {t('chat.foundCount', { count: filteredMessages.length })}
                </span>
              ) : null}
            </div>
          ) : null}
        </header>

        <div
          className="sn-chat-feed"
          data-drag-active={isDragActive}
          onDragEnter={(event) => {
            if (onSendImages && event.dataTransfer?.types.includes('Files')) {
              event.preventDefault()
              setIsDragActive(true)
            }
          }}
          onDragLeave={(event) => {
            const nextTarget = event.relatedTarget

            if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
              setIsDragActive(false)
            }
          }}
          onDragOver={(event) => {
            if (onSendImages) {
              event.preventDefault()
            }
          }}
          onDrop={handleFeedDrop}
          ref={feedRef}
        >
          {isDragActive ? (
            <div aria-live="polite" className="sn-chat-feed__drop-target" role="status">
              <UiIcon name="image" />
              <strong>{t('chat.dropImages')}</strong>
            </div>
          ) : null}
          {hiddenCount > 0 ? (
            <button
              className="sn-chat-feed__earlier"
              aria-busy={!!pending && pending.limit !== Infinity}
              aria-disabled={!!pending}
              onClick={() => requestMessages(visibleLimit + visibleMessagesStep)}
              type="button"
            >
              {t('chat.showEarlier', { count: hiddenCount })}
            </button>
          ) : null}

          {messages.length === 0 ? (
            <div className="sn-chat-feed__empty">
              <span aria-hidden="true" className="sn-chat-feed__empty-plate">
                <UiIcon className="sn-icon" name="chats" />
              </span>
              <strong>{t('chat.emptyTitle')}</strong>
              <p>
                {t('chat.emptyBody')}{' '}
                {hasRemote
                  ? t('chat.emptyRemote')
                  : t('chat.emptyLocal')}
              </p>
              <code>{t('chat.emptyHint')}</code>
            </div>
          ) : null}
          {messages.length > 0 && visibleMessages.length === 0 ? (
            <div className="sn-chat-feed__empty sn-chat-feed__empty--compact">
              <span aria-hidden="true" className="sn-chat-feed__empty-plate">
                <UiIcon className="sn-icon" name="search" />
              </span>
              <strong>{t('chat.noMatches')}</strong>
              <p>{t('chat.noMatchesHint')}</p>
              <button
                className="sn-chat-feed__earlier"
                onClick={() => {
                  setSearchQuery('')
                  setPinnedOnly(false)
                }}
                type="button"
              >
                {t('chat.clearFilters')}
              </button>
            </div>
          ) : null}

          {groups.map((group) => (
            <section
              className="sn-chat-day"
              id={`sn-chat-day-${group.key}`}
              key={`${note.id}-${group.key}`}
            >
              <div className="sn-chat-day__chip-row">
                <span className="sn-chat-day__chip">{group.label}</span>
              </div>
              {group.messages.map((message) => (
                <MessageBubble
                  isEditing={editingMessageId === message.id}
                  key={message.id}
                  message={message}
                  onCancelEdit={cancelEdit}
                  onDelete={onDeleteMessage}
                  onSetPinned={onSetMessagePinned}
                  onStartEdit={setEditingMessageId}
                  onSubmitEdit={submitEdit}
                />
              ))}
            </section>
          ))}
        </div>

        {loadFailed ? (
          <div className="sn-chat-transfer-status" data-tone="error" role="alert">
            {t('chat.loadEarlierFailed')}
          </div>
        ) : null}
        {imageSendError || isSendingImages ? (
          <div
            aria-live="polite"
            className="sn-chat-transfer-status"
            data-tone={imageSendError ? 'error' : 'progress'}
            role={imageSendError ? 'alert' : 'status'}
          >
            <span>
              {imageSendError ?? t('chat.savingImages')}
            </span>
            {imageSendError && onDismissImageError ? (
              <button
                aria-label={t('chat.dismissImageError')}
                className="sn-tool"
                onClick={onDismissImageError}
                type="button"
              >
                <UiIcon className="sn-icon sn-icon--16" name="close" />
              </button>
            ) : null}
          </div>
        ) : null}

        <footer className="sn-chat-footer">
          <ChatComposer
            leadingControl={
              <ChatAuthorPicker
                onChange={setComposeSide}
                otherName={otherParticipantName}
                value={composeSide}
              />
            }
            onPickImageFiles={
              onSendImages ? (files) => onSendImages(files, composeAuthor) : null
            }
            onSubmit={(content) => onSendMessage(content, composeAuthor)}
            placeholder={t('chat.message')}
            submitLabel={t('chat.sendMessage')}
          />
        </footer>
      </section>
    </ImageSourceContext.Provider>
  )
}
