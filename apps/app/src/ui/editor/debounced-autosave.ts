/**
 * Where a draft stands. Reported rather than inferred, because the caller
 * cannot see it: `hasPending()` is true throughout a save, so a component
 * checking it around the write learns nothing about whether that write is the
 * one still outstanding.
 */
export type AutosaveStatus = 'idle' | 'queued' | 'saving' | 'error'

export type AutosaveErrorContext<TValue> = {
  closed: boolean
  value: TValue
}

export type DebouncedAutosaveOptions<TValue> = {
  delayMs: number
  /** Ceiling for the retry backoff after a failed save. */
  maxRetryDelayMs?: number
  onError?: (error: unknown, context: AutosaveErrorContext<TValue>) => void
  onStatusChange?: (status: AutosaveStatus) => void
  save(value: TValue): Promise<void> | void
}

const defaultMaxRetryDelayMs = 30_000

export type DebouncedAutosave<TValue> = {
  /** Re-arms retries after React StrictMode's simulated unmount→remount pass. */
  activate(): void
  cancel(): void
  /**
   * Ends the editor's lifecycle: cancels pending timers, ignores later
   * schedules, and makes at most one final attempt to save the captured draft
   * without re-arming retries on failure.
   */
  close(): Promise<boolean>
  flush(): Promise<void>
  /** Flushes pending/in-flight work while open and reports whether all drafts landed. */
  flushNow(): Promise<boolean>
  getStatus(): AutosaveStatus
  hasPending(): boolean
  schedule(value: TValue): void
}

type DraftQueue = Pick<DebouncedAutosave<unknown>, 'flushNow' | 'hasPending' | 'getStatus'>

/** An idle field may be edited while the other field is still saving. */
export async function flushEditorDrafts(title: DraftQueue, body: DraftQueue): Promise<boolean> {
  do {
    const [titleOk, bodyOk] = await Promise.all([title.flushNow(), body.flushNow()])
    if (!titleOk || !bodyOk || title.getStatus() === 'error' || body.getStatus() === 'error') {
      return false
    }
  } while (title.hasPending() || body.hasPending())
  return true
}

export function createDebouncedAutosave<TValue>({
  delayMs,
  maxRetryDelayMs = defaultMaxRetryDelayMs,
  onError,
  onStatusChange,
  save,
}: DebouncedAutosaveOptions<TValue>): DebouncedAutosave<TValue> {
  let timeout: ReturnType<typeof setTimeout> | null = null
  let pendingValue: TValue | null = null
  let pending = false
  let closed = false
  let generation = 0
  let inFlightFlush: Promise<boolean> | null = null
  let retryDelayMs = delayMs
  let status: AutosaveStatus = 'idle'

  function setStatus(next: AutosaveStatus) {
    if (next === status) {
      return
    }

    status = next

    if (!closed) {
      onStatusChange?.(next)
    }
  }

  function clearTimer() {
    if (timeout) {
      clearTimeout(timeout)
      timeout = null
    }
  }

  function armTimer(delay: number) {
    if (closed) {
      return
    }

    clearTimer()
    timeout = setTimeout(() => {
      timeout = null

      if (!closed) {
        void flushNow()
      }
    }, delay)
  }

  // `pending` stays true until the save has actually landed: the editor's
  // echo-suppression relies on hasPending() to shield unsaved content, so
  // clearing it before (or despite a failed) save opens a window where a
  // live-query echo could roll the editor back and drop the draft.
  async function runFlush(): Promise<boolean> {
    const runGeneration = generation

    while (pending) {
      if (generation !== runGeneration) {
        return true
      }

      clearTimer()
      const value = pendingValue as TValue

      setStatus('saving')

      try {
        await save(value)
      } catch (error) {
        if (generation !== runGeneration) {
          return true
        }

        if (closed) {
          // A closed editor has no surface left to inform the user or reconcile
          // against a newer session (e.g. after locking and re-unlocking the
          // note). Stop all retries and release the draft immediately.
          clearTimer()
          pendingValue = null
          pending = false
          retryDelayMs = delayMs
          status = 'error'
          onError?.(error, { closed: true, value })
          return false
        }

        onError?.(error, { closed: false, value })

        // Staying pending is right while the editor is open — the draft is
        // still the only copy of the work. Keep trying, with backoff between
        // attempts, so transient failures recover automatically.
        setStatus('error')
        armTimer(retryDelayMs)
        retryDelayMs = Math.min(retryDelayMs * 2, maxRetryDelayMs)
        return false
      }

      if (generation !== runGeneration) {
        return true
      }

      retryDelayMs = delayMs

      // Clear only when no newer draft arrived while the save was in flight.
      if (pendingValue === value) {
        pendingValue = null
        pending = false
        setStatus('idle')
      } else {
        // Something was typed mid-save. The work is not saved, whatever the
        // write that just finished managed to store.
        setStatus('queued')
      }
    }

    return true
  }

  function flushNow(): Promise<boolean> {
    clearTimer()

    // An idle flush must not occupy the slot until the next microtask. A
    // draft scheduled immediately afterwards still needs its own flush.
    if (!pending && !inFlightFlush) {
      return Promise.resolve(true)
    }

    if (!inFlightFlush) {
      inFlightFlush = runFlush().finally(() => {
        inFlightFlush = null
      })
    }

    return inFlightFlush
  }

  return {
    activate() {
      closed = false
    },
    cancel() {
      generation += 1
      clearTimer()
      pendingValue = null
      pending = false
      retryDelayMs = delayMs

      if (!closed) {
        setStatus('idle')
      } else {
        status = 'idle'
      }
    },
    close() {
      closed = true
      clearTimer()

      if (!pending && !inFlightFlush) {
        return Promise.resolve(true)
      }

      return flushNow()
    },
    flush() {
      return flushNow().then(() => undefined)
    },
    flushNow,
    getStatus() {
      return status
    },
    hasPending() {
      return pending
    },
    schedule(value) {
      if (closed) {
        return
      }

      pendingValue = value
      pending = true
      setStatus('queued')
      // Fresh keystrokes deserve a prompt attempt, whatever the last one cost.
      retryDelayMs = delayMs
      armTimer(delayMs)
    },
  }
}
