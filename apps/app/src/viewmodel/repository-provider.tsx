import { useEffect, useMemo, type PropsWithChildren } from 'react'
import type { ImageRepository, NoteRepository } from '@/repository/contracts'
import {
  ImageRepositoryContext,
  ImageSourceResolverContext,
} from '@/viewmodel/image-repository-context'
import { createImageUrlCache } from '@/viewmodel/image-url-cache'
import type { NoteId } from '@/shared/contracts'
import { RepositoryContext, StartupSelectionContext } from '@/viewmodel/repository-context'

export type RepositoryProviderProps = PropsWithChildren<{
  repository: NoteRepository
  startupSelection?: Promise<NoteId | null>
  imageRepository?: ImageRepository | null
}>

export function RepositoryProvider({
  children,
  repository,
  startupSelection,
  imageRepository = null,
}: RepositoryProviderProps) {
  // One app-wide object-URL cache so the editor and the gallery share URLs.
  const resolver = useMemo(
    () =>
      imageRepository
        ? createImageUrlCache((imageId, tier) => imageRepository.getImageBlob(imageId, tier))
        : null,
    [imageRepository],
  )

  useEffect(() => () => resolver?.clear(), [resolver])

  return (
    <RepositoryContext.Provider value={repository}>
      <ImageRepositoryContext.Provider value={imageRepository}>
        <ImageSourceResolverContext.Provider value={resolver}>
          <StartupSelectionContext.Provider value={startupSelection}>
            {children}
          </StartupSelectionContext.Provider>
        </ImageSourceResolverContext.Provider>
      </ImageRepositoryContext.Provider>
    </RepositoryContext.Provider>
  )
}
