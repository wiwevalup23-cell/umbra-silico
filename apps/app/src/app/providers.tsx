import { useEffect, useState, type PropsWithChildren } from 'react'
import { createRepositories } from '@/repository'
import type { ImageRepository, NoteRepository } from '@/repository/contracts'
import { detectPlatform } from '@/platform'
import { createSyncEngine, type SyncEngine } from '@/sync'
import { readSiliconSupabaseConfig } from '@/sync/supabase/supabase-config'
import type { NoteId } from '@/shared/contracts'
import { publicAsset } from '@/shared/public-asset'
import { RepositoryProvider, SyncEngineProvider, useAppUiStore } from '@/viewmodel'

function ProviderState({ error }: { error?: string }) {
  return (
    <main className="sn-provider-state" role={error ? 'alert' : 'status'}>
      <section className="sn-provider-state__window">
        <img
          alt=""
          aria-hidden="true"
          src={publicAsset('assets/umbra-silico-eclipse-compass-u.svg')}
        />
        <div>
          <span>Umbra Silico</span>
          <strong>{error ? 'Local notebook unavailable' : 'Opening local notebook'}</strong>
          <p>{error ?? 'Preparing your private workspace…'}</p>
        </div>
        {!error ? <span className="sn-provider-state__pulse" aria-hidden="true" /> : null}
      </section>
    </main>
  )
}

type AppProvidersProps = PropsWithChildren<{ preloadEditor?: () => Promise<void> }>

export function AppProviders({ children, preloadEditor }: AppProvidersProps) {
  const [startupSelection, setStartupSelection] = useState<Promise<NoteId | null>>()
  const [repository, setRepository] = useState<NoteRepository | null>(null)
  const [imageRepository, setImageRepository] = useState<ImageRepository | null>(null)
  const [syncEngine, setSyncEngine] = useState<SyncEngine | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    async function bootRepository() {
      try {
        const runtime = detectPlatform()
        const { noteRepository: nextRepository, imageRepository: nextImageRepository } =
          await createRepositories({
            runtime,
            userId: 'local_user',
            deviceId: `${runtime}_device`,
            databaseName:
              runtime === 'tauri' ? 'silicon-nostalgia.db' : 'silicon-nostalgia-local',
          })

        if (cancelled) return
        // The hint is metadata only. Warm the code while the selected document
        // loads through its ordinary live query. A failed preload cannot cancel
        // selection, and the editor can still use its normal lazy import.
        const selection = (nextRepository.firstVisibleNoteHint?.().then(hint => {
          const ui = useAppUiStore.getState()
          if (!cancelled && hint?.preloadEditor && ui.activeFolderId === undefined &&
              (!ui.activeNoteId || ui.activeNoteId === hint.id)) {
            void preloadEditor?.().catch(() => undefined)
          }
          return hint?.id ?? null
        }) ?? nextRepository.firstVisibleNoteId?.())?.catch(() => null)

        // Deferred expiry GC is optional; crash recovery and orphan cleanup
        // already completed inside createRepositories before UI publication.
        void nextImageRepository.purgeExpiredImages().catch(() => undefined)
        const supabaseConfig = readSiliconSupabaseConfig()
        let nextSyncEngine: SyncEngine | null = null

        if (supabaseConfig) {
          try {
            const {
              createSiliconSupabaseClient,
              createSupabaseRemoteGateway,
            } = await import('@/sync/supabase')

            nextSyncEngine = createSyncEngine({
              noteRepository: nextRepository,
              remoteGateway: createSupabaseRemoteGateway({
                client: createSiliconSupabaseClient(supabaseConfig),
              }),
            })
          } catch (remoteSetupError) {
            void remoteSetupError
          }
        }

        if (!cancelled) {
          setStartupSelection(selection)
          setRepository(nextRepository)
          setImageRepository(nextImageRepository)
          setSyncEngine(nextSyncEngine)
        }
      } catch (bootError) {
        if (!cancelled) {
          setError(bootError instanceof Error ? bootError.message : 'Repository boot failed.')
        }
      }
    }

    void bootRepository()

    return () => {
      cancelled = true
    }
  }, [preloadEditor])

  if (error) {
    return <ProviderState error={error} />
  }

  if (!repository) {
    return <ProviderState />
  }

  return (
    <RepositoryProvider
      imageRepository={imageRepository}
      repository={repository}
      startupSelection={startupSelection}
    >
      <SyncEngineProvider syncEngine={syncEngine}>{children}</SyncEngineProvider>
    </RepositoryProvider>
  )
}
