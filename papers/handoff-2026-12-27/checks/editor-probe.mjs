// Umbra Silico · stage 1.1 · reproducible module probes for N1 (baseline 4ea7f6b).
// From apps/app after npm ci, using Node.js 24:
//   node --input-type=module < /path/to/editor-probe.mjs
// Exit 0: neither symptom observed. 1: at least one symptom reproduced.
// Exit 2: setup/fixture failed. This probe does NOT exercise React or a browser.
// All dependencies are local. Only a disposable fake-indexeddb database is used.

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'

async function withTimeout(promise, name) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for ' + name)), 10000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function visibleNote(repository, id) {
  const query = repository.liveNote(id)
  try {
    for (let i = 0; i < 100; i++) {
      const note = query.getSnapshot()
      if (note && !note.isLocked) return note
      await tick()
    }
    throw new Error('Expected the reopened note to be visible.')
  } finally {
    query.dispose()
  }
}

async function previousSession({ DefaultNoteRepository, DexieNotesStore, documentV1Contract, createDebouncedAutosave }) {
  const store = new DexieNotesStore({ databaseName: 'umbra-n1-fixture-' + randomUUID() })
  const repository = new DefaultNoteRepository({
    localStore: store, userId: 'fixture-user', deviceId: 'fixture-device',
  })
  const recorded = []
  const firstCommitted = Promise.withResolvers()
  const resumeAfterCommit = Promise.withResolvers()
  const credentials = { masterPassword: randomUUID() }
  const doc = (text) => ({
    ...documentV1Contract.createEmpty(),
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  })
  let autosave
  try {
    const id = await repository.createNote({ title: 'Synthetic note' })
    async function write(text) {
      const revision = await repository.updateNote(id, { document: doc(text) })
      recorded.push({ text, revision })
    }
    autosave = createDebouncedAutosave({
      delayMs: 60000,
      async save(text) {
        try {
          await write(text)
        } catch (error) {
          if (text === 'old first') firstCommitted.reject(error)
          throw error
        }
        if (text === 'old first') {
          firstCommitted.resolve()
          // Simulate post-commit work, e.g. awaiting reconcileNoteImages in
          // active-note-view-model.ts. The repository's write lock is free.
          await resumeAfterCommit.promise
        }
      },
    })
    autosave.schedule('old first')
    const first = autosave.flushNow()
    await withTimeout(firstCommitted.promise, 'initial write')
    autosave.schedule('old second')
    // An external lock and unmount, not the normal guarded toolbar action.
    await repository.lockNote(id, credentials)
    const closing = autosave.close()
    await repository.unlockNoteForSession(id, credentials)
    await write('new edit')
    const before = await visibleNote(repository, id)
    if (before.preview !== 'new edit') throw new Error('New session failed to save.')
    resumeAfterCommit.resolve()
    const [, closed] = await withTimeout(Promise.all([first, closing]), 'old editor shutdown')
    const after = await visibleNote(repository, id)
    const reproduced = after.preview === 'old second' && after.localRevision > before.localRevision
    if (!reproduced && after.preview !== 'new edit') throw new Error('Unexpected final document.')
    return { scenario: 'previous-session-write', reproduced, recorded, closed, finalPreview: after.preview }
  } finally {
    autosave?.cancel()
    resumeAfterCommit.resolve()
    await store.db.delete()
  }
}

async function crossField({ createDebouncedAutosave }) {
  const resumeBody = Promise.withResolvers()
  let failedAfterClose = false
  const body = createDebouncedAutosave({ delayMs: 60000, save: () => resumeBody.promise })
  const title = createDebouncedAutosave({
    delayMs: 60000,
    async save() { throw new Error('Synthetic title write failure') },
    onError(_error, context) { failedAfterClose = context.closed },
  })
  try {
    body.schedule('body')
    // Model the one-shot Promise.all in NoteEditor.flushPendingChanges at
    // 4ea7f6b. This deliberately does not import/render the React component.
    // If the UI guard changes, validate that change with an AppWorkspace test.
    const transition = Promise.all([title.flushNow(), body.flushNow()])
    title.schedule('new title while body is saving')
    resumeBody.resolve()
    const results = await withTimeout(transition, 'two-field flush')
    const pendingAtTransition = title.hasPending()
    const wouldLeave = results.every(Boolean)
    if (wouldLeave) await withTimeout(Promise.all([title.close(), body.close()]), 'final close')
    return {
      scenario: 'cross-field-flush-model', reproduced: wouldLeave && pendingAtTransition,
      results, pendingAtTransition, failedAfterClose, pendingAfterClose: title.hasPending(),
    }
  } finally {
    resumeBody.resolve()
    body.cancel()
    title.cancel()
  }
}

async function main() {
  await import('fake-indexeddb/auto')
  const { createServer } = await import('vite')
  const vite = await createServer({
    configFile: false, envDir: false, publicDir: false,
    resolve: { alias: { '@': resolve('src') } },
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  })
  try {
    const load = (path) => vite.ssrLoadModule('/src/' + path + '.ts')
    const { DefaultNoteRepository } = await load('repository/note-repository')
    const { DexieNotesStore } = await load('local-store/dexie/dexie-notes-store')
    const { documentV1Contract } = await load('shared/contracts/index')
    const { createDebouncedAutosave } = await load('ui/editor/debounced-autosave')
    const modules = { DefaultNoteRepository, DexieNotesStore, documentV1Contract, createDebouncedAutosave }
    let findings = 0
    for (const run of [previousSession, crossField]) {
      const result = await run(modules)
      console.log(JSON.stringify(result))
      if (result.reproduced) findings++
    }
    console.log('Reproduced ' + findings + '/2 symptoms. No browser or React UI was run.')
    process.exitCode = findings > 0 ? 1 : 0
  } finally {
    await vite.close()
  }
}

main().catch((error) => {
  console.error('Probe setup or fixture failed:', error.message)
  process.exitCode = 2
})
