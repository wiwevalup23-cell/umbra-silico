import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  imageIdSchema,
  noteIdSchema,
  type ImageId,
  type NoteImageListItem,
} from '@/shared/contracts'
import {
  ImageSourceContext as DocumentImageSourceContext,
  useImageSource as useDocumentImageSource,
} from '@/ui/document'
import {
  ImageSourceContext as LightweightImageSourceContext,
  useImageSource as useLightweightImageSource,
} from '@/ui/document/images'
import { NoteImageGallery } from '@/ui/components/notes/NoteImageGallery'
import { createImageUrlCache } from '@/viewmodel/image-url-cache'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanupTasks: Array<() => void> = []

afterEach(() => {
  while (cleanupTasks.length > 0) {
    cleanupTasks.pop()?.()
  }
  vi.restoreAllMocks()
})

function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanupTasks.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return { container, root }
}

describe('stage 1 neon: shared image context and gallery URL lifecycle', () => {
  it('exposes the exact same ImageSourceContext and useImageSource from both entry points', () => {
    expect(LightweightImageSourceContext).toBe(DocumentImageSourceContext)
    expect(useLightweightImageSource).toBe(useDocumentImageSource)
  })

  it('resolves and releases URLs cleanly across @/ui/document provider and @/ui/document/images consumer', async () => {
    const revoked: string[] = []
    let counter = 0
    URL.createObjectURL = vi.fn(() => `blob:stage1-shared-${(counter += 1)}`)
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url)
    })

    const cache = createImageUrlCache(
      async () => new Blob([new Uint8Array(8)], { type: 'image/webp' }),
      { maxEntries: 1, maxTotalBytes: 4096 },
    )
    const firstId = imageIdSchema.parse('image_stage1_first')
    const secondId = imageIdSchema.parse('image_stage1_second')

    function Consumer({ id }: { id: ImageId }) {
      const state = useLightweightImageSource(id, 'thumb')
      return <output>{state.status === 'ready' ? state.url : state.status}</output>
    }

    const { container, root } = mount()

    await act(async () => {
      root.render(
        <DocumentImageSourceContext.Provider value={cache}>
          <Consumer id={firstId} />
        </DocumentImageSourceContext.Provider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toBe('blob:stage1-shared-1')

    // Unmount consumer -> ref count drops to 0, so requesting a second image evicts the first.
    await act(async () => {
      root.render(
        <DocumentImageSourceContext.Provider value={cache}>
          {null}
        </DocumentImageSourceContext.Provider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      await cache.request(secondId, 'thumb')
    })

    expect(revoked).toEqual(['blob:stage1-shared-1'])
  })

  it('loads and releases NoteImageGallery thumbnail URLs cleanly on unmount', async () => {
    const revoked: string[] = []
    let counter = 0
    URL.createObjectURL = vi.fn(() => `blob:stage1-gallery-${(counter += 1)}`)
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url)
    })

    const cache = createImageUrlCache(
      async () => new Blob([new Uint8Array(8)], { type: 'image/webp' }),
      { maxEntries: 1, maxTotalBytes: 4096 },
    )
    const noteId = noteIdSchema.parse('note_stage1_gallery')
    const thumbId = imageIdSchema.parse('image_stage1_thumb')
    const evictorId = imageIdSchema.parse('image_stage1_evictor')
    const images: NoteImageListItem[] = [
      {
        id: thumbId,
        noteId,
        width: 800,
        height: 600,
        createdAt: '2026-07-27T10:00:00.000Z',
        isEncrypted: false,
        mimeType: 'image/webp',
      },
    ]

    const { container, root } = mount()

    await act(async () => {
      root.render(
        <NoteImageGallery
          images={images}
          onSelectImage={vi.fn()}
          resolver={cache}
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector<HTMLImageElement>('img')?.src).toContain(
      'blob:stage1-gallery-1',
    )

    await act(async () => {
      root.render(null)
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      await cache.request(evictorId, 'thumb')
    })

    expect(revoked).toEqual(['blob:stage1-gallery-1'])
  })
})
