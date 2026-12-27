import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  createChatDocumentFromMessages,
  createChatFeed,
  parseChatMessages,
  removeChatMessage,
  setChatMessagePinned,
  updateChatMessage,
} from '@/chat'
import {
  createDraftLocalNote,
  deviceIdSchema,
  noteIdSchema,
  userIdSchema,
  type DocumentNode,
} from '@/shared/contracts'
import { createUnavailableNoteRepository } from '@/repository'
import type { ChatWindow } from '@/shared/contracts/chat'
import { RepositoryProvider, useChatViewModel } from '@/viewmodel'
import { ChatShell } from '@/ui/components/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const now = '2026-12-28T12:00:00.000Z'
function history(size: number) {
  return createChatDocumentFromMessages(
    Array.from({ length: size }, (_, index) => ({
      id: 'm' + index,
      side: index < 2 ? 'other' : 'self',
      senderName: index === 0 ? 'Аня' : index === 1 ? 'Вера' : null,
      createdAt: index === 0 ? '2026-10-15T12:00:00.000Z' : now,
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: index === 0 ? 'Заметка за октябрь' : 'Строка ' + index },
      ] }],
    })),
  )
}

describe('long chat feed', () => {
  it('projects the tail without reading earlier content and keeps original fallback offsets', () => {
    const doc = history(1000)
    const logs = doc.content.content as DocumentNode[]
    const first = logs[0].content![0] as DocumentNode
    const content = first.content
    const read = vi.fn(() => content)
    Object.defineProperty(first, 'content', { get: read })
    logs[3].content!.splice(15, 0, { type: 'paragraph' }, { type: 'chatMessage' })
    const feed = createChatFeed(doc)
    const tail = feed.readFrom(901)
    expect(feed.length).toBe(1001)
    expect(tail).toHaveLength(100)
    expect(tail[0].id).toBe('m900')
    expect(feed.otherParticipant).toBe('Аня')
    expect(read).not.toHaveBeenCalled()
    expect(feed.readFrom(880)[21]).toBe(tail[0])
    const all = feed.readFrom(0)
    expect(read).toHaveBeenCalledTimes(1)
    expect(all[315].id).toBe('chatMessage-3-16')
    expect(all).toEqual(parseChatMessages(doc))
  })

  it('copies only the modified container and stops at the first occurrence', () => {
    const doc = history(301)
    const logs = doc.content.content as DocumentNode[]
    logs[3].content!.push(logs[1].content![1])
    for (const result of [
      removeChatMessage(doc, 'm101'),
      updateChatMessage(doc, 'm101', { content: [], editedAt: now }),
      setChatMessagePinned(doc, 'm101', now),
    ]) {
      const next = result.content.content!
      expect(next[1]).not.toBe(logs[1])
      for (const i of [0, 2, 3]) expect(next[i]).toBe(logs[i])
    }
    expect(removeChatMessage(doc, 'missing')).toBe(doc)
    expect(logs[1].content).toHaveLength(100)
  })

  it('loads earlier messages, filters the full history and keeps focus on stable bubbles', () => {
    const doc = setChatMessagePinned(history(105), 'm0', now)
    const feed = createChatFeed(doc)
    const reads = vi.spyOn(feed, 'readFrom')
    const note = createDraftLocalNote({
      id: noteIdSchema.parse('chat-feed'),
      deviceId: deviceIdSchema.parse('device'),
      userId: userIdSchema.parse('user'),
      document: doc,
      now,
      title: 'Test',
    })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!
    const bubbles = () => container.querySelectorAll('[data-message-id]')
    try {
      act(() => root.render(
        <ChatShell
          note={note}
          messages={feed}
          onChangeTitle={vi.fn(async () => undefined)}
          onDeleteMessage={vi.fn()}
          onEditMessage={vi.fn()}
          onRequestLock={vi.fn()}
          onSendMessage={vi.fn()}
          onSetMessagePinned={vi.fn()}
        />,
      ))
      expect(bubbles()).toHaveLength(100)
      expect(reads.mock.calls).toEqual([[5]])
      const last = button('[data-message-id="m104"] button')
      last.focus()
      act(() => button('.sn-chat-feed__earlier').click())
      expect(bubbles()).toHaveLength(105)
      expect(document.activeElement).toBe(last)
      const tools = button('.sn-chat-titlebar__tools-trigger')
      act(() => tools.click())
      expect(container.querySelectorAll('select option')).toHaveLength(3)
      const pinned = button('button[aria-pressed]')
      act(() => pinned.click())
      expect(bubbles()).toHaveLength(1)
      expect(bubbles()[0].getAttribute('data-message-id')).toBe('m0')
      act(() => pinned.click())
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
      const search = (query: string) => act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      search('ОКТЯБРЬ')
      expect(bubbles()).toHaveLength(1)
      expect(bubbles()[0].getAttribute('data-message-id')).toBe('m0')
      search('вЕрА')
      expect(bubbles()).toHaveLength(1)
      expect(bubbles()[0].getAttribute('data-message-id')).toBe('m1')
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
      expect(document.activeElement).toBe(tools)
      expect(bubbles()).toHaveLength(1)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
  it('waits for the workspace snapshot, recovers from failure and discards a late tools request', async () => {
    const full = history(102)
    const tail = history(102)
    const first = tail.content.content![0] as DocumentNode
    first.content = first.content!.slice(2)
    const note = createDraftLocalNote({
      id: noteIdSchema.parse('windowed'),
      deviceId: deviceIdSchema.parse('device'),
      userId: userIdSchema.parse('user'),
      document: full, now, title: 'Chat',
    })
    const repository = createUnavailableNoteRepository()
    const container = document.createElement('div')
    const root = createRoot(container)
    const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!
    const bubbles = () => container.querySelectorAll('[data-message-id]')
    const tools = () => button('.sn-chat-titlebar__tools-trigger')
    const earlier = () => button('.sn-chat-feed__earlier')
    const clicked = vi.fn()
    const resolve = vi.fn(async () => undefined)
    function Windowed({ id, window }: { id: string; window?: ChatWindow }) {
      const current = { ...note, id: noteIdSchema.parse(id), document: window ? tail : full, chatWindow: window }
      const vm = useChatViewModel(current, resolve)
      return <ChatShell
        note={current}
        messages={vm.feed}
        onChangeTitle={resolve}
        onDeleteMessage={clicked}
        onEditMessage={clicked}
        onRequestLock={clicked}
        onSendMessage={clicked}
        onSetMessagePinned={clicked}
      />
    }
    function render(id: string, window?: ChatWindow) {
      act(() => root.render(
        <RepositoryProvider repository={repository}>
          <Windowed id={id} window={window} />
        </RepositoryProvider>,
      ))
    }
    const loadMore = vi.fn<ChatWindow['loadMore']>().mockResolvedValue(undefined)
    const partial = { total: 102, otherParticipant: 'Аня', loadMore }
    try {
      render('first', partial)
      expect(bubbles()).toHaveLength(100)
      expect(bubbles()[0].getAttribute('data-message-id')).toBe('m2')
      loadMore.mockRejectedValueOnce(new Error('Synthetic read error'))
      await act(async () => { earlier().click() })
      expect(loadMore).toHaveBeenCalledWith(200)
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      await act(async () => { earlier().click() })
      expect(earlier().getAttribute('aria-busy')).toBe('true')
      expect(bubbles()).toHaveLength(100)
      render('first')
      expect(bubbles()).toHaveLength(102)
      expect(container.querySelector('[role="alert"]')).toBeNull()
      render('second', partial)
      let release!: () => void
      loadMore.mockImplementationOnce(() => new Promise<void>((done) => { release = done }))
      act(() => tools().click())
      expect(loadMore).toHaveBeenLastCalledWith(Infinity)
      render('second')
      expect(container.querySelector('.sn-chat-tools')).toBeNull()
      render('third', partial)
      await act(async () => { release() })
      expect(container.querySelector('.sn-chat-tools')).toBeNull()
      await act(async () => { tools().click() })
      expect(container.querySelector('.sn-chat-tools')).toBeNull()
      render('third')
      expect(container.querySelector('.sn-chat-tools')).not.toBeNull()
      expect(container.querySelectorAll('select option')).toHaveLength(3)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

})
