import { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { noteIdSchema, type NoteId } from '@/shared/contracts'
import { useReadingPosition } from '@/ui/editor/use-reading-position'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it.each([false, true])('restores only the matching session position in the correct scroll container (mobile=%s)', mobile => {
  const a = noteIdSchema.parse('first')
  const b = noteIdSchema.parse('second')
  const cache = new Map<NoteId, number>()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  function View({ id }: { id: NoteId }) {
    const desk = useRef<HTMLDivElement>(null)
    const paper = useRef<HTMLDivElement>(null)
    useReadingPosition(id, cache, desk, paper, mobile)
    return <div ref={desk}><div ref={paper} /></div>
  }
  const show = (id: NoteId) => act(() => { root.render(<View key={id} id={id} />) })
  const viewport = () => host.querySelector(mobile ? ':scope > div > div' : ':scope > div') as HTMLDivElement
  const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(300)
  const content = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(1500)
  try {
    show(a)
    viewport().scrollTop = 787
    viewport().dispatchEvent(new Event('scroll'))
    show(b)
    expect(viewport().scrollTop).toBe(0)
    viewport().scrollTop = 240
    viewport().dispatchEvent(new Event('scroll'))
    show(a)
    expect(viewport().scrollTop).toBe(787)
    expect(cache.get(b)).toBe(240)
    show(b)
    cache.delete(a)
    show(a)
    expect(viewport().scrollTop).toBe(0)
  } finally {
    act(() => root.unmount())
    host.remove()
    height.mockRestore()
    content.mockRestore()
  }
})
