import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { NoteList } from '@/ui/components/notes/NoteList'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'
import '../src/index.css'

type Counts = { NoteList: number; NoteCard: number }
type Sample = Counts & { action: string; commitMs: number; frameMs: number }
declare global {
  var counts: Counts
  var measure: (action: string) => Promise<Sample>
}

const root = createRoot(globalThis.document.getElementById('root')!)
let notes: NoteListItem[] = Array.from({ length: 1000 }, (_, index) => ({
  id: ('bench_' + index) as NoteId, title: 'Synthetic note ' + index,
  preview: index % 2 ? '' : 'Synthetic preview ' + index,
  updatedAt: new Date(1700000000000 - index * 1000).toISOString(),
  isLocked: false, parentFolderId: null, syncStatus: 'synced',
  tags: index % 4 ? [] : ['sample'], propertyMarkers: index % 3 ? [] : ['important'],
}))
let active = 0
let version = 0
const frame = () => new Promise<number>((resolve) => globalThis.requestAnimationFrame(resolve))

// Always pass fresh callbacks, just like the workspace. A database refresh
// also creates fresh row objects and arrays even for unchanged notes.
globalThis.measure = async (action: string) => {
  if (action === 'select') active = 1 - active
  if (action === 'edit') {
    version++
    notes = notes.map((note, i) => ({
      ...note, tags: [...note.tags!], propertyMarkers: [...note.propertyMarkers!],
      title: i === 0 ? 'Edited ' + version : note.title,
    }))
  }
  await frame()
  globalThis.counts = { NoteList: 0, NoteCard: 0 }
  const start = globalThis.performance.now()
  flushSync(() => root.render(
    <TranslationProvider locale="ru">
      <div className="sn-library-panel" style={{ height: '850px', width: '350px' }}>
        <NoteList activeNoteId={notes[active].id} notes={notes}
          onCreateNote={() => {}} onOpenLockedNote={() => {}} onSelectNote={() => {}}
          onDeleteNote={() => {}} onDragNoteStart={() => {}} onMoveNote={() => {}} />
      </div>
    </TranslationProvider>,
  ))
  const commitMs = globalThis.performance.now() - start
  await frame()
  const frameMs = globalThis.performance.now() - start
  const cards = globalThis.document.querySelectorAll('.sn-note-card')
  if (cards.length >= 100 || cards[0]?.closest('li')?.getAttribute('aria-setsize') !== String(notes.length)
      || cards[active].getAttribute('aria-pressed') !== 'true'
      || cards[0].querySelector('strong')?.textContent !== notes[0].title) {
    throw new Error('Unexpected rendered selection or title')
  }
  return { action, mounted: cards.length, ...globalThis.counts, commitMs, frameMs }
}
