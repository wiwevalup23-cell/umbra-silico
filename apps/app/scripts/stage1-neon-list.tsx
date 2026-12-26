import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import type { NoteId, NoteListItem } from '@/shared/contracts/note'
import type { Locale } from '@/shared/i18n'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'
import { NoteList } from '@/ui/components/notes/NoteList'

type UpdateMeasurement = {
  frameMs: number
  reactCommitMs: number
  version: number
}

type HarnessApi = {
  cardCount: number
  locale: Locale
  ready: boolean
  updateFirstRow(): Promise<UpdateMeasurement>
}

declare global {
  var __STAGE1_LIST__: HarnessApi | undefined
}

const noop = () => undefined

function buildSyntheticNotes(count: number): NoteListItem[] {
  const now = new Date()
  const todayBase = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    12,
    0,
    0,
    0,
  ).getTime()
  const dayMs = 86_400_000

  return Array.from({ length: count }, (_, index) => {
    let offsetMs: number

    if (index % 4 === 0) {
      // Today (HH:mm formatter)
      offsetMs = -(index % 360) * 60_000
    } else if (index % 10 === 1) {
      // Yesterday ("Yesterday" / "Вчера")
      offsetMs = -dayMs
    } else if (index % 4 !== 3) {
      // Same year (day + short month) — keep within current year safely
      const daysBack = 2 + (index % Math.max(3, Math.min(180, now.getMonth() * 28 + now.getDate() - 2)))
      offsetMs = -daysBack * dayMs
    } else {
      // Previous year (dd.mm.yy)
      offsetMs = -(400 + (index % 200)) * dayMs
    }

    return {
      id: `note_synth_${index}` as NoteId,
      title: `Synthetic Note ${index}`,
      preview: `Synthetic preview line for item ${index} measuring NoteList rendering`,
      isLocked: false,
      parentFolderId: null,
      updatedAt: new Date(todayBase + offsetMs).toISOString(),
      syncStatus: 'dirty',
      kind: 'standard',
      propertyStatus: index % 3 === 0 ? 'active' : 'none',
      propertyMarkers: index % 5 === 0 ? ['important'] : [],
      tags: [`tag-${index % 12}`, 'stage1'],
    }
  })
}

export function ListHarness({ count, locale }: { count: number; locale: Locale }) {
  const [notes, setNotes] = useState<NoteListItem[]>(() => buildSyntheticNotes(count))
  const versionRef = useRef(0)
  const commitDurationRef = useRef(0)
  const pendingResolveRef = useRef<((measurement: UpdateMeasurement) => void) | null>(null)
  const startTimeRef = useRef(0)

  useLayoutEffect(() => {
    if (!pendingResolveRef.current) {
      return
    }
    commitDurationRef.current = globalThis.performance.now() - startTimeRef.current
  }, [notes])

  useEffect(() => {
    const resolve = pendingResolveRef.current

    if (!resolve) {
      return
    }

    pendingResolveRef.current = null
    const version = versionRef.current
    const reactCommitMs = commitDurationRef.current

    globalThis.requestAnimationFrame(() => {
      globalThis.setTimeout(() => {
        const frameMs = globalThis.performance.now() - startTimeRef.current
        resolve({ frameMs, reactCommitMs, version })
      }, 0)
    })
  }, [notes])

  const updateFirstRow = useCallback(() => {
    return new Promise<UpdateMeasurement>((resolve) => {
      const nextVersion = versionRef.current + 1
      versionRef.current = nextVersion
      pendingResolveRef.current = resolve

      globalThis.requestAnimationFrame(() => {
        startTimeRef.current = globalThis.performance.now()
        setNotes((previous) =>
          previous.map((item, index) =>
            index === 0
              ? {
                  ...item,
                  preview: `Updated synthetic preview #${nextVersion}`,
                  updatedAt: new Date(Date.now() - nextVersion * 1000).toISOString(),
                }
              : item,
          ),
        )
      })
    })
  }, [])

  useEffect(() => {
    globalThis.__STAGE1_LIST__ = {
      cardCount: notes.length,
      locale,
      ready: true,
      updateFirstRow,
    }
  }, [locale, notes.length, updateFirstRow])

  return (
    <TranslationProvider locale={locale}>
      <div className="sn-app-shell" style={{ height: '100vh', width: '360px' }}>
        <NoteList
          activeNoteId={notes[0]?.id ?? null}
          notes={notes}
          onCreateNote={noop}
          onDeleteNote={noop}
          onOpenLockedNote={noop}
          onSelectNote={noop}
        />
      </div>
    </TranslationProvider>
  )
}

const params = new globalThis.URLSearchParams(globalThis.location.search)
const localeParam = params.get('locale')
const locale: Locale = localeParam === 'en' ? 'en' : 'ru'
const count = Math.max(1, Number(params.get('count') ?? '1000') || 1000)
const rootElement = globalThis.document.getElementById('root')

if (rootElement) {
  createRoot(rootElement).render(<ListHarness count={count} locale={locale} />)
}
