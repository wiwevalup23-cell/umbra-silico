// Standalone Vite entry embedded by stage9-native.py, never loaded by the app.
import { getIdentifier } from '@tauri-apps/api/app'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { listChangeKey } from '@/local-store/contracts'
import { createBackup, restoreBackup } from '@/backup/backup-service'
import {
  appendChatMessage, createChatDocumentFromMessages, parseChatMessages,
  type AppendChatMessageInput,
} from '@/chat'
import { createTauriFsBlobStore } from '@/local-store/fs/tauri-fs-blob-store'
import { initializeSqliteNotesStore, SqliteNotesStore } from '@/local-store/sqlite/sqlite-notes-store'
import { loadTauriSqliteDatabase, type TauriSqliteDatabase } from '@/local-store/sqlite/tauri-sqlite-driver'
import { DefaultNoteRepository } from '@/repository/note-repository'

const report: Record<string, unknown> = { ok: false }

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function same(actual: unknown, expected: unknown, label: string) {
  check(JSON.stringify(actual) === JSON.stringify(expected), label)
}

async function library(name: 'source' | 'restored') {
  const db = await loadTauriSqliteDatabase('sqlite:stage9-' + name + '.db')
  await initializeSqliteNotesStore(db)
  const store = new SqliteNotesStore(db)
  const repo = new DefaultNoteRepository({
    localStore: store, userId: 'stage9-user', deviceId: 'stage9-device',
  })
  return { db, store, repo }
}

function message(i: number): AppendChatMessageInput {
  const text = i === 250 ? 'ЛЁД%_250' : 'Синтетика ' + i
  return {
    id: 'm' + i, createdAt: '2026-12-29T00:00:00.000Z',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }
}

async function pages(db: TauriSqliteDatabase, expected: number[]) {
  const rows = await db.select<{ id: string; refs: number }>('select id, refs from chat_pages order by refs, id')
  same(rows.map(row => row.refs), expected, 'Unexpected page references ' + JSON.stringify(rows))
  return rows
}

async function numericBindings(db: TauriSqliteDatabase) {
  // No column affinity. SQLite would silently coerce integral REALs to INTEGERs
  // in a declared integer column, hiding a regression in the Rust IPC bridge.
  await db.executeTransaction([
    { query: 'create table stage9_bindings (a, b, c, d, e, f)' },
    {
      query: 'insert into stage9_bindings values ($1, $2, $3, $4, $5, $6)',
      bindValues: [23, -7, Number.MAX_SAFE_INTEGER, 0.25, '42', null],
    },
  ])
  const [row] = await db.select<{ kinds: string; valuesOk: number }>(
    "select typeof(a)||','||typeof(b)||','||typeof(c)||','||typeof(d)||','||typeof(e)||','||typeof(f) as kinds, " +
    "a = 23 and b = -7 and c = 9007199254740991 and d = 0.25 and e = '42' and f is null as valuesOk " +
    'from stage9_bindings',
  )
  report.bindings = row
  check(row.valuesOk === 1, 'Changed parameter value')
  check(row.kinds === 'integer,integer,integer,real,text,null', 'Changed SQLite parameter types')
}

async function run() {
  report.step = 'open'
  const { db, store, repo } = await library('source')
  const root = await repo.createFolder({ name: 'Корень' })
  const target = await repo.createFolder({ name: 'Перенос', parentFolderId: root })
  const child = await repo.createFolder({ name: 'Вложенная', parentFolderId: target })

  report.step = 'chat'
  const first = createChatDocumentFromMessages(Array.from({ length: 250 }, (_, i) => message(i)))
  const id = await repo.createNote({
    title: 'Диалог', parentFolderId: target, document: first,
    properties: { kind: 'chat', tags: ['ЗАМЕТКИ'], markers: [], status: 'none' },
  })
  const initial = await pages(db, [2, 2, 2])
  const updated = appendChatMessage(first, message(250))
  same(await repo.firstVisibleNoteHint(), { id, preloadEditor: false }, 'Chat loaded a standard editor')
  const list = repo.liveNoteList()
  const read = store.listNotes.bind(store)
  try {
    await new Promise<void>(resolve => {
      const stop = list.subscribe(() => { stop(); resolve() })
    })
    same(list.getSnapshot().map(row => row.id), [id], 'Initial projection')
    const queries: Array<readonly string[] | null> = []
    store.listNotes = ids => {
      queries.push(ids ?? null)
      return read(ids)
    }
    await repo.updateNote(id, { document: updated })
    same(queries, [[id]], 'Expected a single targeted metadata query')
    same(list.getSnapshot(), await read(), 'Stale metadata after editing chat')
    report.singleRow = { queries: queries.length, rows: queries[0]?.length, preloadEditor: false }
  } finally {
    list.dispose()
    store.listNotes = read
  }
  const next = await pages(db, [1, 2, 3, 3])
  const reused = next.filter(row => row.refs === 3 && initial.some(old => old.id === row.id))
  check(reused.length === 2, 'Unchanged pages were not reused')
  const tail = await store.getWorkspaceNote(id, 100)
  check(tail?.total === 251 && tail.note.document, 'Invalid workspace window')
  same(parseChatMessages(tail.note.document), parseChatMessages(updated).slice(-100), 'Wrong tail')
  check((await store.readChatPage(id, 2))?.content?.length === 51, 'Incomplete last page')
  report.chat = { total: tail.total, tail: 100, lastPage: 51, reused: reused.length }

  report.step = 'rollback'
  for (let i = 0; i < 9; i++) {
    await repo.createNote({ title: 'Контроль ' + i, parentFolderId: target })
  }
  const priorStamp = await store.getSyncState(listChangeKey)
  const priorFolders = await store.listFolders()
  const priorNotes = await store.listFolderNotes(target)
  await db.execute("create trigger stage9_stop before insert on note_ops begin select raise(abort, 'stage9 rollback'); end")
  let rejected = false
  try {
    await repo.deleteFolder(target)
  } catch (error) {
    if (!String(error).includes('stage9 rollback')) throw error
    rejected = true
  } finally {
    await db.execute('drop trigger stage9_stop')
  }
  check(rejected, 'Trigger did not abort the transaction')
  same(await store.getSyncState(listChangeKey), priorStamp, 'List generation rollback')
  same(await store.listFolders(), priorFolders, 'Folder rollback')
  same(await store.listFolderNotes(target), priorNotes, 'Note rollback')
  check(await store.countPendingOps() === 11, 'History rollback')
  await pages(db, [1, 2, 3, 3])

  report.step = 'deleteFolderBatch'
  await repo.deleteFolder(target)
  const folders = await store.listFolders()
  check(!folders.some(folder => folder.id === target), 'Deleted folder remains visible')
  check(folders.find(folder => folder.id === child)?.parentFolderId === root, 'Lost child')
  const moved = await store.listFolderNotes(root)
  check(moved.length === 10 && (await store.listFolderNotes(target)).length === 0, 'Partial move')
  check(await store.countPendingOps() === 21, 'Incomplete history')
  await pages(db, [1, 3, 4, 4])
  report.folder = { rollback: true, moved: moved.length, children: 1 }

  report.step = 'search'
  for (const search of ['лЁд%_250', 'ДИАЛ', 'заметки']) {
    const list = repo.liveNoteList({ search })
    try {
      await list.refresh()
      same(list.getSnapshot().map(note => note.id), [id], 'Missing match for ' + search)
    } finally {
      list.dispose()
    }
  }
  same(await store.searchNoteIds('лёд%_25_'), [], 'Underscore treated as wildcard')
  report.search = { matches: 3, negative: 1 }

  report.step = 'listVersions'
  const versions = await repo.listNoteVersions(id)
  same(versions.map(version => version.isCurrent), [true, false, false], 'Current version')
  const history = await store.listNoteOps(id)
  same(versions.map(version => version.opId), history.map(op => op.opId), 'History order')
  same(await store.getNoteOp(id, versions[2].opId), history[2], 'Single operation')
  report.versions = versions.length

  report.step = 'migration'
  const full = await store.getNote(id)
  check(full?.document, 'Missing chat')
  same(parseChatMessages(full.document), parseChatMessages(updated), 'Chat after move')
  for (const mode of ['inline', 'paged'] as const) {
    await store.migrateChatStorage(id, mode)
    await pages(db, mode === 'inline' ? [] : [1, 3, 4, 4])
    same(await store.getNote(id), full, 'Changed note after ' + mode)
    same(await store.listNoteOps(id), history, 'Changed history after ' + mode)
  }
  report.migrations = ['inline', 'paged']

  report.step = 'backup'
  const bundle = JSON.parse(JSON.stringify(await createBackup({ noteRepository: repo }, { includeImages: false })))
  const restored = await library('restored')
  const firstRestore = await restoreBackup({ noteRepository: restored.repo }, bundle)
  check(firstRestore.notesAdded === 10 && firstRestore.foldersAdded === 2, 'Incomplete restore')
  const secondRestore = await restoreBackup({ noteRepository: restored.repo }, bundle)
  check(secondRestore.notesSkipped === 10 && secondRestore.foldersSkipped === 2, 'Duplicate restore')
  await pages(restored.db, [1, 1, 1])
  same((await restored.store.getNote(id))?.document, full.document, 'Restored chat contents')
  same(await restored.store.searchNoteIds('лёд%_250'), [id], 'Restored search')
  same(await restored.repo.listNoteVersions(id), [], 'Unrequested history on restore')
  report.backup = { added: firstRestore.notesAdded, skipped: secondRestore.notesSkipped }

  report.step = 'numericBindings'
  await numericBindings(db)
  report.step = 'complete'
  report.ok = true
}

async function main() {
  // Refuse to write even the result marker under the application's real identifier.
  if (await getIdentifier() !== 'app.umbra.stage9native') return
  try {
    await run()
  } catch (error) {
    report.error = String(error)
  }
  await createTauriFsBlobStore().write('stage9-result.json', new TextEncoder().encode(JSON.stringify(report)))
  await getCurrentWindow().close()
}

void main()
