import { Profiler, StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createDraftLocalNote, deviceIdSchema, noteIdSchema, userIdSchema,
} from '@/shared/contracts'
import { EditorShell, type EditorShellApi } from '@/ui/editor'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
  vi.restoreAllMocks()
})

it.each(['en', 'ru'] as const)('shows an editable body on the first commit and saves the first edit once (%s)', async locale => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup.push(() => {
    act(() => root.unmount())
    host.remove()
  })
  const note = createDraftLocalNote({
    id: noteIdSchema.parse('early'), userId: userIdSchema.parse('test'),
    deviceId: deviceIdSchema.parse('device'), now: '2026-12-30T01:00:00.000Z', title: 'Early note',
  })
  const api = { current: null as EditorShellApi | null }
  const fallback = vi.fn(async () => 2)
  const open = vi.fn(() => ({
    saveTitle: vi.fn(async () => 2), saveDocument: vi.fn(async () => 2), close: vi.fn(),
  }))
  const body = () => host.querySelector<HTMLElement & { editor: Editor }>(
    '.sn-tiptap-prosemirror[contenteditable=true]',
  )
  const commits: boolean[] = []
  act(() => root.render(
    <StrictMode>
      <TranslationProvider locale={locale}>
        <Profiler id="editor" onRender={() => { commits.push(Boolean(body()?.editor)) }}>
          <EditorShell note={note} openSession={open} editorApiRef={api}
            onChangeDocument={fallback} onChangeTitle={fallback} />
        </Profiler>
      </TranslationProvider>
    </StrictMode>,
  ))
  expect(commits[0]).toBe(true)
  const title = host.querySelector<HTMLTextAreaElement>('#sn-editor-title')!
  title.focus()
  title.setSelectionRange(1, 4)
  await act(async () => { await new Promise<number>(resolve => requestAnimationFrame(resolve)) })
  expect(document.activeElement).toBe(title)
  expect([title.selectionStart, title.selectionEnd]).toEqual([1, 4])
  title.scrollTop = 190
  act(() => title.blur())
  expect(title.scrollTop).toBe(0)
  const current = open.mock.results.at(-1)!.value
  act(() => { body()!.editor.commands.insertContent('Первое слово') })
  await act(async () => { expect(await api.current!.flushPendingChanges()).toBe(true) })
  expect(current.saveDocument).toHaveBeenCalledTimes(1)
  expect(current.saveDocument).toHaveBeenCalledWith(expect.objectContaining({
    content: expect.objectContaining({ content: [expect.objectContaining({
      content: [{ type: 'text', text: 'Первое слово' }],
    })] }),
  }))
  for (const previous of open.mock.results.slice(0, -1)) {
    expect(previous.value.saveDocument).not.toHaveBeenCalled()
    expect(previous.value.close).toHaveBeenCalledTimes(1)
  }
  expect(fallback).not.toHaveBeenCalled()
})
