import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDebouncedAutosave,
  flushEditorDrafts,
  type AutosaveStatus,
} from '@/ui/editor/debounced-autosave'
import { mergeAutosaveStatus } from '@/ui/editor/autosave-status'

afterEach(() => {
  vi.useRealTimers()
})

describe('saving the whole editor', () => {
  it('drains edits made during a retry, even on a second pass across fields', async () => {
    vi.useFakeTimers()
    const writes: string[] = []
    const body = createDebouncedAutosave<string>({
      delayMs: 800,
      save(value) {
        writes.push(value)
        title.schedule('final title')
      },
    })
    const title = createDebouncedAutosave<string>({
      delayMs: 800,
      save(value) {
        if (!writes.length) {
          writes.push('failed')
          throw new Error('disk full')
        }
        writes.push(value)
        if (value === 'retry title') body.schedule('late body')
      },
    })
    title.schedule('retry title')
    expect(await flushEditorDrafts(title, body)).toBe(false)
    expect(title.hasPending()).toBe(true)
    expect(await flushEditorDrafts(title, body)).toBe(true)
    expect(writes).toEqual(['failed', 'retry title', 'late body', 'final title'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports a concurrent blur failure without immediately retrying it', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const saving = new Promise<void>((resolve) => { finish = resolve })
    const save = vi.fn(async () => { throw new Error('disk full') })
    const title = createDebouncedAutosave<string>({ delayMs: 800, save })
    const body = createDebouncedAutosave<string>({ delayMs: 800, save: () => saving })
    body.schedule('slow body')
    const leaving = flushEditorDrafts(title, body)
    title.schedule('late title')
    await title.flush()
    finish()
    expect(await leaving).toBe(false)
    expect(save).toHaveBeenCalledOnce()
    expect(title.hasPending()).toBe(true)
    title.cancel()
  })
})

describe('editor debounced autosave', () => {
  it('saves only the latest scheduled value after the debounce window', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 450,
      save,
    })

    autosave.schedule('first')
    autosave.schedule('second')

    await vi.advanceTimersByTimeAsync(449)
    expect(save).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(save).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledWith('second')
    expect(autosave.hasPending()).toBe(false)
  })

  it('flushes a pending value immediately', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 450,
      save,
    })

    autosave.schedule('now')
    await autosave.flush()

    expect(save).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledWith('now')

    await vi.advanceTimersByTimeAsync(450)
    expect(save).toHaveBeenCalledOnce()
  })

  it('does not let an idle flush swallow a new manual save in the same turn', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => undefined)
    const autosave = createDebouncedAutosave<string>({ delayMs: 800, save })
    const idle = autosave.flush()
    autosave.schedule('new draft')
    await autosave.flush()
    await idle
    expect(save).toHaveBeenCalledExactlyOnceWith('new draft')
    expect(autosave.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps trying after a failed save instead of abandoning the draft', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('the disk was busy'))
      .mockResolvedValue(undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 450,
      onError,
      save,
    })

    autosave.schedule('the only copy')
    await vi.advanceTimersByTimeAsync(450)

    expect(save).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledOnce()
    // The draft is still the only copy of the work, so it stays shielded.
    expect(autosave.hasPending()).toBe(true)

    await vi.advanceTimersByTimeAsync(450)

    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith('the only copy')
    expect(autosave.hasPending()).toBe(false)
  })

  it('backs off between consecutive failures and caps the wait', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {
      throw new Error('still failing')
    })
    const autosave = createDebouncedAutosave<string>({
      delayMs: 100,
      maxRetryDelayMs: 400,
      onError: () => undefined,
      save,
    })

    autosave.schedule('draft')

    for (const [attempt, wait] of [100, 100, 200, 400, 400].entries()) {
      await vi.advanceTimersByTimeAsync(wait)
      expect(save).toHaveBeenCalledTimes(attempt + 1)
    }

    autosave.cancel()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(save).toHaveBeenCalledTimes(5)
  })

  it('retries promptly again once the writer recovers', async () => {
    vi.useFakeTimers()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockResolvedValue(undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 100,
      onError: () => undefined,
      save,
    })

    autosave.schedule('draft')
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(200)

    expect(save).toHaveBeenCalledTimes(3)
    expect(autosave.hasPending()).toBe(false)

    // The backoff must not carry over: the next edit is a fresh start.
    autosave.schedule('next edit')
    await vi.advanceTimersByTimeAsync(100)

    expect(save).toHaveBeenCalledTimes(4)
    expect(save).toHaveBeenLastCalledWith('next edit')
  })

  it('does not report a draft saved when one was typed mid-save', async () => {
    vi.useFakeTimers()
    let release: () => void = () => undefined
    const save = vi.fn<(value: string) => Promise<void>>(
      () => new Promise<void>((resolve) => { release = resolve }),
    )
    const statuses: string[] = []
    const autosave = createDebouncedAutosave<string>({
      delayMs: 100,
      onStatusChange: (status) => statuses.push(status),
      save,
    })

    autosave.schedule('first')
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses).toEqual(['queued', 'saving'])

    // Typing while the write is in flight. The write that finishes a moment
    // later stored the *older* draft, so answering "saved" would be a lie —
    // and it used to be one, because the finishing save had the last word.
    autosave.schedule('second')
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(0)
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(statuses).toEqual(['queued', 'saving', 'queued', 'saving'])
    expect(autosave.hasPending()).toBe(true)

    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(statuses.at(-1)).toBe('idle')
    expect(save).toHaveBeenLastCalledWith('second')
  })

  it('walks the whole way from typed to saved, and back on failure', async () => {
    vi.useFakeTimers()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('the disk was busy'))
      .mockResolvedValue(undefined)
    const statuses: string[] = []
    const autosave = createDebouncedAutosave<string>({
      delayMs: 100,
      onStatusChange: (status) => statuses.push(status),
      onError: () => undefined,
      save,
    })

    autosave.schedule('one')
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses).toEqual(['queued', 'saving', 'idle'])

    autosave.schedule('two')
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses).toEqual(['queued', 'saving', 'idle', 'queued', 'saving', 'error'])

    // The retry lands and the badge recovers without the user doing anything.
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses.at(-1)).toBe('idle')
  })

  it('says nothing when nothing changed', async () => {
    vi.useFakeTimers()
    const statuses: string[] = []
    const autosave = createDebouncedAutosave<string>({
      delayMs: 100,
      onStatusChange: (status) => statuses.push(status),
      save: vi.fn(async () => undefined),
    })

    // Repeated keystrokes are all one queued draft; a status that re-announced
    // itself would re-render the badge on every character.
    autosave.schedule('a')
    autosave.schedule('ab')
    autosave.schedule('abc')

    expect(statuses).toEqual(['queued'])
  })

  it('lets an explicit flush pre-empt the backoff wait', async () => {
    vi.useFakeTimers()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 800,
      onError: () => undefined,
      save,
    })

    autosave.schedule('draft')
    await vi.advanceTimersByTimeAsync(800)
    expect(save).toHaveBeenCalledOnce()

    // Ctrl+S, or closing the tab: the user should not wait out the backoff.
    await autosave.flush()

    expect(save).toHaveBeenCalledTimes(2)
    expect(autosave.hasPending()).toBe(false)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('stops timers and reports failure on close() when the final save fails', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const onStatusChange = vi.fn()
    const save = vi.fn(async () => {
      throw new Error('locked')
    })
    const autosave = createDebouncedAutosave<string>({
      delayMs: 800,
      onError,
      onStatusChange,
      save,
    })

    autosave.schedule('last draft')
    onStatusChange.mockClear()

    const ok = await autosave.close()
    expect(ok).toBe(false)
    expect(save).toHaveBeenCalledExactlyOnceWith('last draft')
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      { closed: true, value: 'last draft' },
    )
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(autosave.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    // Subsequent schedules on a closed autosave are ignored.
    autosave.schedule('late noise')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(save).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('handles an already in-flight save failing after close() with zero retry timers', async () => {
    vi.useFakeTimers()
    let failInFlight!: (error: Error) => void
    const onError = vi.fn()
    const save = vi.fn(
      () => new Promise<void>((_resolve, reject) => { failInFlight = reject }),
    )
    const autosave = createDebouncedAutosave<string>({
      delayMs: 400,
      onError,
      save,
    })

    autosave.schedule('in-flight draft')
    const flushing = autosave.flushNow()
    const closing = autosave.close()

    failInFlight(new Error('disk offline'))

    expect(await flushing).toBe(false)
    expect(await closing).toBe(false)
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      { closed: true, value: 'in-flight draft' },
    )
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('finishes a mid-save edit captured before close() and stops cleanly', async () => {
    vi.useFakeTimers()
    const resolvers: Array<() => void> = []
    const save = vi.fn(
      () => new Promise<void>((resolve) => { resolvers.push(resolve) }),
    )
    const autosave = createDebouncedAutosave<string>({
      delayMs: 400,
      save,
    })

    autosave.schedule('v1')
    void autosave.flushNow()
    autosave.schedule('v2')
    const closing = autosave.close()

    resolvers.shift()?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith('v2')

    resolvers.shift()?.()
    expect(await closing).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('supports StrictMode close() followed by activate() without disabling retries', async () => {
    vi.useFakeTimers()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(undefined)
    const autosave = createDebouncedAutosave<string>({
      delayMs: 200,
      onError: () => undefined,
      save,
    })

    autosave.activate()
    expect(await autosave.close()).toBe(true)
    autosave.activate()

    autosave.schedule('strict draft')
    await vi.advanceTimersByTimeAsync(200)
    expect(save).toHaveBeenCalledTimes(1)
    expect(autosave.hasPending()).toBe(true)

    await vi.advanceTimersByTimeAsync(200)
    expect(save).toHaveBeenCalledTimes(2)
    expect(autosave.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancel() suppresses an in-flight failure and clears timers', async () => {
    vi.useFakeTimers()
    let fail!: (error: Error) => void
    const onError = vi.fn()
    const save = vi.fn(
      () => new Promise<void>((_resolve, reject) => { fail = reject }),
    )
    const autosave = createDebouncedAutosave<string>({
      delayMs: 200,
      onError,
      save,
    })

    autosave.schedule('discard me')
    const inFlight = autosave.flushNow()
    autosave.cancel()
    fail(new Error('ignored'))

    expect(await inFlight).toBe(true)
    expect(onError).not.toHaveBeenCalled()
    expect(autosave.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('one badge over the document and the title', () => {
  const cases: Array<[AutosaveStatus, AutosaveStatus, string]> = [
    ['idle', 'idle', 'saved'],
    ['saving', 'idle', 'saving'],
    ['idle', 'saving', 'saving'],
    // Unsaved work outranks a write already under way: something still needs
    // saving, and the Save button has to stay reachable for it.
    ['saving', 'queued', 'queued'],
    ['queued', 'saving', 'queued'],
    ['queued', 'idle', 'queued'],
    // A failure is the one thing the reader has to act on.
    ['error', 'queued', 'error'],
    ['idle', 'error', 'error'],
    ['error', 'saving', 'error'],
  ]

  for (const [documentStatus, titleStatus, expected] of cases) {
    it(`reads ${expected} when the document is ${documentStatus} and the title is ${titleStatus}`, () => {
      expect(mergeAutosaveStatus(documentStatus, titleStatus)).toBe(expected)
    })
  }
})
