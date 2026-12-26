import type { NoteId } from '@/shared/contracts'

/** One writer per note in this repository. Unrelated notes can make progress. */
export class NoteWriteQueue {
  private readonly tails = new Map<NoteId, Promise<unknown>>()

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
