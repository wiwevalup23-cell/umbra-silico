// Synthetic benchmark. Pass the path to another checkout's apps/app as argument 1 for baseline.
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { argv, stdout } from 'node:process'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'vite'

const root = resolve(argv[2] || '.')
const server = await createServer({
  root, configFile: false, envDir: false, publicDir: false,
  resolve: { alias: { '@': resolve(root,'src') } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  optimizeDeps: { noDiscovery: true },
})
const load = path => server.ssrLoadModule('/src/' + path + '.ts')
const { DefaultNoteRepository } = await load('repository/note-repository')
const { createDraftLocalNote } = await load('shared/contracts/index')
const { createChatDocumentFromMessages, appendChatMessage } = await load('chat/chat-log')
const { initializeSqliteNotesStore, SqliteNotesStore } = await load('local-store/sqlite/sqlite-notes-store')
const { DexieNotesStore } = await load('local-store/dexie/dexie-notes-store')
const ids = { userId: 'synthetic', deviceId: 'device' }
const now = '2026-01-01T00:00:00.000Z'
let requests = 0
for (const proto of [globalThis.IDBObjectStore.prototype, globalThis.IDBIndex.prototype]) {
  for (const key of ['get','getKey','getAll','getAllKeys','openCursor','openKeyCursor','put','add','delete','count']) {
    const fn = proto[key]
    if (fn) proto[key] = function (...args) { requests++; return fn.apply(this, args) }
  }
}
async function connect(kind) {
  if (kind === 'Dexie') {
    const store = new DexieNotesStore({ databaseName: randomUUID() })
    await store.db.open()
    return { store, close: () => store.db.delete() }
  }
  const db = new DatabaseSync(':memory:')
  const bind = values => Object.fromEntries(values.map((v,i) => ['$'+(i+1),v]))
  const driver = {
    async select(sql, values = []) { requests++; return db.prepare(sql).all(bind(values)) },
    async execute(sql, values = []) {
      requests++
      return { rowsAffected: Number(db.prepare(sql).run(bind(values)).changes) }
    },
  }
  await initializeSqliteNotesStore(driver)
  return { store: new SqliteNotesStore(driver), close: () => db.close() }
}

const paragraph = text => ({ type: 'paragraph', content: [{type:'text', text}] })
const message = i => ({id:'m'+i, createdAt:now, content:[paragraph('Сообщение '+i)]})
const body = count => ({schemaVersion:1, editor:'tiptap',content:{type:'doc',
  content:Array.from({length:count},(_,i)=>paragraph('Синтетический абзац '+i+'а'.repeat(64)))}})
async function run(kind, scenario, size, round) {
  const {store,close} = await connect(kind)
  const repo = new DefaultNoteRepository({...ids,localStore:store})
  const stats = {kind,scenario,size,round}
  async function timed(label, action) {
    requests=0
    const start = performance.now()
    const value = await action()
    stats[label+'Ms'] = +(performance.now()-start).toFixed(2)
    stats[label+'Requests'] = requests
    return value
  }
  try {
    if (scenario === 'editing') {
      const document = body(size)
      const id = await repo.createNote({ document })
      const query = repo.liveWorkspaceNote?.(id) ?? repo.liveNote(id)
      try {
        await query.refresh()
        const releases = query.subscribe(() => {})
        const times = []
        const target = Math.floor(size / 2)
        for (let i=0; i<24; i++) {
          const blocks = document.content.content.slice()
          blocks[target] = paragraph('Правка ' + i)
          const next = { ...document, content: { type: 'doc', content: blocks } }
          const start = performance.now()
          await repo.updateNote(id, { document: next })
          const elapsed = performance.now() - start
          assert.deepEqual(query.getSnapshot().document.content.content[target], blocks[target])
          if (i>=4) times.push(+elapsed.toFixed(2))
        }
        releases()
        stats.samples = times
      } finally { query.dispose() }
    } else if (scenario === 'folder' || scenario === 'library') {
      const parentFolderId = await repo.createFolder({name:'Synthetic'})
      const notes = Array.from({length:size},(_,i)=>createDraftLocalNote({
        ...ids, id:'n'+i, now, title:'Заметка '+i, parentFolderId, document:body(3),
      }))
      const report = await timed('restore',()=>repo.restoreBackupData({notes,folders:[],cryptoProfile:null}))
      assert.equal(report.notesAdded,size)
      if (scenario==='folder') {
        const list = repo.liveNoteList()
        const tree = repo.liveFolderTree()
        await Promise.all([list.refresh(),tree.refresh()])
        let emits=0
        list.subscribe(()=>emits++)
        await timed('delete',()=>repo.deleteFolder(parentFolderId))
        assert.equal(list.getSnapshot().filter(n=>n.parentFolderId===null).length,size)
        stats.emits=emits
        list.dispose()
        tree.dispose()
      } else {
        const found = await timed('liveSearch', async () => {
          const q = repo.liveNoteList({search:'МЕТКА 0'})
          try {
            if (q.getIsLoading()) await new Promise(resolve => q.subscribe(resolve))
            return q.getSnapshot()
          } finally { q.dispose() }
        })
        assert.equal(found.length, 1)
        assert.equal((await timed('list',()=>store.listNotes())).length,size)
        assert.equal((await timed('search',()=>store.searchNoteIds('МЕТКА 0'))).length,1)
        assert.equal((await timed('bodySearch',()=>store.searchNoteIds('ЧесКИЙ Абз'))).length,size)
      }
    } else {
      const chat = scenario==='chat'
      const document = chat ? createChatDocumentFromMessages(Array.from({length:size},(_,i)=>message(i))) : body(size)
      const id=await timed('create',()=>repo.createNote({document}))
      if (chat) {
        const view = await timed('openTail', async () => {
          const q = repo.liveWorkspaceNote?.(id) ?? repo.liveNote(id)
          try {
            if (q.getIsLoading()) await new Promise(resolve => q.subscribe(resolve))
            return q.getSnapshot()
          } finally { q.dispose() }
        })
        stats.openMessages = view.document.content.content.reduce((n,page)=>n+page.content.length,0)
        assert.equal(view.document.content.content.at(-1).content.at(-1).attrs.id,'m'+(size-1))
        assert.equal(stats.openMessages,repo.liveWorkspaceNote ? 100 : size)
      }
      const next=chat ? appendChatMessage(document,message(size)) : body(size+1)
      await timed('edit',()=>repo.updateNote(id,{document:next}))
      await timed('title',()=>repo.updateNote(id,{title:'changed'}))
      const versions=await timed('versions',()=>repo.listNoteVersions(id))
      assert.equal(versions.length,3)
      await timed('restoreVersion',()=>repo.restoreNoteVersion(id,versions.at(-1).opId))
      assert.deepEqual((await repo.getNote(id)).document,document)
      if (chat && store.readChatPage) {
        const page=await timed('lastPage',()=>store.readChatPage(id,Math.ceil(size/100)-1))
        assert.equal(page.content.at(-1).attrs.id,'m'+(size-1))
      }
    }
    stdout.write(JSON.stringify(stats)+'\n')
  } finally { await close() }
}
try {
  for (const kind of ['SQLite','Dexie']) {
    if (argv[3] === 'editing') {
      for (let i=1; i<=3; i++) await run(kind, 'editing', 1000, i)
      continue
    }
    for (const [scenario, sizes] of [['folder',[100]],['document',[1000]],['chat',[1000,10000]],['library',[100,1000,5000,10000]]]) {
      if (argv[3] && !argv[3].split(',').includes(scenario)) continue
      for (const size of sizes) for (let i=1;i<=3;i++) await run(kind,scenario,size,i)
    }
  }
} finally { await server.close() }
