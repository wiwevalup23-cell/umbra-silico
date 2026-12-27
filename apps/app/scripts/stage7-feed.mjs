// Run in apps/app. Optionally pass another checkout's apps/app for the baseline.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { argv, stdout } from 'node:process'
import { createServer } from 'vite'

const root = resolve(argv[2] || '.')
const server = await createServer({
  root, configFile: false, envDir: false, publicDir: false,
  resolve: { alias: { '@': resolve(root, 'src') } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  optimizeDeps: { noDiscovery: true },
})

try {
  const chat = await server.ssrLoadModule('/src/chat/chat-log.ts')
  const now = '2026-12-28T02:00:00.000Z'

  function sample(count) {
    return chat.createChatDocumentFromMessages(Array.from({ length: count }, (_, i) => ({
      id: 'm' + i,
      side: i % 3 ? 'self' : 'other',
      senderName: i % 3 ? null : 'Лена',
      createdAt: now,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Строка ' + i }] }],
    })))
  }

  // Isolates feed projection from storage, validation, and React/DOM costs.
  function open(doc) {
    if (chat.createChatFeed) {
      const feed = chat.createChatFeed(doc)
      return [feed.readFrom(feed.length - 100), feed.otherParticipant]
    }
    const all = chat.parseChatMessages(doc)
    const counts = new Map()
    for (const message of all) {
      if (message.side === 'other' && message.senderName) {
        counts.set(message.senderName, (counts.get(message.senderName) ?? 0) + 1)
      }
    }
    const name = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    return [all.slice(-100), name]
  }

  function medianMs(action) {
    const values = []
    for (let i = 0; i < 12; i++) {
      const before = performance.now()
      action()
      const elapsed = performance.now() - before
      if (i >= 3) values.push(elapsed)
    }
    return +values.sort((a, b) => a - b)[4].toFixed(4)
  }

  for (const size of [1000, 10000, 30000]) {
    const doc = sample(size)
    const target = 'm' + Math.floor(size / 2)
    const edit = () => chat.updateChatMessage(doc, target, {
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Правка' }] }],
      editedAt: now,
    })
    const openMs = medianMs(() => open(doc))
    const editMs = medianMs(edit)
    const changed = edit()
    const replaced = changed.content.content.filter((page, i) => page !== doc.content.content[i]).length
    assert.equal(chat.parseChatMessages(changed)[size / 2].editedAt, now)

    // Instrument only the count pass so accessors do not distort timings.
    let reads = 0
    const probe = sample(size)
    for (const log of probe.content.content) {
      for (const node of log.content) {
        const content = node.content
        Object.defineProperty(node, 'content', {
          get() { reads++; return content },
        })
      }
    }
    const [visible, name] = open(probe)
    assert.equal(name, 'Лена')
    assert.deepEqual(visible, chat.parseChatMessages(doc).slice(-100))
    assert.equal(reads, chat.createChatFeed ? 100 : size)
    assert.equal(replaced, chat.createChatFeed ? 1 : doc.content.content.length)
    stdout.write(JSON.stringify({ size, runs: 9, openMs, editMs, reads, replaced }) + '\n')
  }
} finally {
  await server.close()
}
