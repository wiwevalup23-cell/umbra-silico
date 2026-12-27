import type { NoteId } from '@/shared/contracts'

/** One writer per note in this repository. Unrelated notes can make progress. */
export class NoteWriteQueue {
  private readonly tails = new Map<NoteId, Promise<unknown>>()

  private readonly editors = new Map<NoteId, symbol>()

  openEditor(noteId: NoteId) {
    const token = Symbol()
    this.editors.set(noteId, token)
    return token
  }

  closeEditor(noteId: NoteId, token?: symbol) {
    if (token === undefined || this.editors.get(noteId) === token) this.editors.delete(noteId)
  }

  assertCurrentEditor(noteId: NoteId, token?: symbol) {
    // Repository writes such as imports and automation do not own an editor.
    if (token !== undefined && this.editors.get(noteId) !== token) {
      throw new Error('Editor write session is stale.')
    }
  }

  /** Reserve the entire set before yielding. Overlapping batches cannot deadlock. */
  async runMany<T>(ids: NoteId[], write: () => Promise<T>): Promise<T> {
    const previous = [...new Set(ids.map(id => this.tails.get(id)).filter(Boolean))]
    const current = Promise.allSettled(previous).then(write)
    for (const id of ids) this.tails.set(id, current)
    try {
      return await current
    } finally {
      for (const id of ids) {
        if (this.tails.get(id) === current) this.tails.delete(id)
      }
    }
  }

  async run<T>(noteId: NoteId, write: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(noteId) ?? Promise.resolve()
    // A failed save still rejects for its caller, but cannot poison the next save.
    const current = previous.then(write, write)
    this.tails.set(noteId, current)
    try {
      return await current
    } finally {
      if (this.tails.get(noteId) === current) {
        this.tails.delete(noteId)
      }
    }
  }
}
