import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { noteIdSchema, type NoteListItem, type NoteVersion } from '@/shared/contracts'
import type { Locale } from '@/shared/i18n'
import { LockModal } from '@/ui/components/notes/LockModal'
import { NoteHistoryDialog } from '@/ui/components/notes/NoteHistoryDialog'
import { TrashView } from '@/ui/components/notes/TrashView'
import { TranslationProvider } from '@/ui/i18n/TranslationProvider'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const note: NoteListItem = {
  id: noteIdSchema.parse('visual_136'),
  isLocked: false,
  parentFolderId: null,
  preview: 'Content',
  syncStatus: 'dirty',
  title: 'Report',
  updatedAt: '2026-06-16T12:00:00.000Z',
}

const version: NoteVersion = {
  opId: 'edit-1',
  noteId: note.id,
  changeType: 'note.update',
  createdAt: note.updatedAt,
  title: note.title,
  preview: note.preview,
  isLocked: false,
  isCurrent: true,
}

function mount() {
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  onTestFinished(() => {
    act(() => root.unmount())
    node.remove()
  })
  return {
    node,
    show(locale: Locale, children: ReactNode) {
      act(() => root.render(<TranslationProvider locale={locale}>{children}</TranslationProvider>))
    },
  }
}

describe('note surfaces follow the selected app language', () => {
  it('updates the trash count and date when switching languages in place', () => {
    const { node, show } = mount()
    const trash = (notes: NoteListItem[]) => (
      <TrashView notes={notes} onBack={vi.fn()} onRestore={vi.fn()} onPurge={vi.fn()} />
    )
    const second = { ...note, id: noteIdSchema.parse('other'), updatedAt: 'invalid' }
    for (const [locale, label] of [['ru', '1 заметка'], ['en', '1 note']] as const) {
      show(locale, trash([note]))
      expect(node.querySelector('.sn-panel-heading__right')?.textContent).toBe(label)
      const date = new Intl.DateTimeFormat(locale, {
        day: '2-digit', month: 'short', year: 'numeric',
      }).format(new Date(note.updatedAt))
      expect(node.querySelector('time')?.textContent).toContain(date)
    }
    show('ru', trash([note, second]))
    expect(node.querySelector('.sn-panel-heading__right')?.textContent).toBe('2 заметки')
    expect(node.querySelectorAll('time')[1].textContent).toBe('Удалена --')
  })

  it('translates the history description, states, list name, current marker and close button', () => {
    const { node, show } = mount()
    const history = (isLoading: boolean, versions: NoteVersion[]) => (
      <NoteHistoryDialog error={null} isLoading={isLoading} isRestoring={false}
        noteTitle={note.title} onClose={vi.fn()} onRestore={vi.fn()} versions={versions} />
    )
    show('ru', history(true, []))
    expect(node.querySelector('#sn-history-description')?.textContent).toContain('Восстановление')
    expect(node.querySelector('[role="status"]')?.textContent).toBe('Загрузка истории…')
    show('ru', history(false, []))
    expect(node.querySelector('.sn-history-dialog__empty')?.textContent).toBe('Сохранённых версий пока нет.')
    show('ru', history(false, [version]))
    expect(node.querySelector('ol')?.getAttribute('aria-label')).toBe('Сохранённые версии')
    expect(node.querySelector('.sn-history-item__kind')?.textContent).toBe('Изменена · текущая')
    expect(node.querySelector('.sn-history-dialog__actions button')?.textContent).toBe('Закрыть')
    show('en', history(false, [version]))
    expect(node.querySelector('ol')?.getAttribute('aria-label')).toBe('Retained versions')
    expect(node.querySelector('.sn-history-item__kind')?.textContent).toBe('Edited · current')
    expect(node.querySelector('.sn-history-dialog__actions button')?.textContent).toBe('Close')
  })

  it('keeps the note ID out of the lock and unlock dialogs in either language', () => {
    const { node, show } = mount()
    for (const mode of ['lock', 'unlock'] as const) {
      for (const [locale, label] of [['ru', 'Шифрование на устройстве'], ['en', 'On-device encryption']] as const) {
        show(locale, <LockModal mode={mode} noteId={note.id} onClose={vi.fn()} />)
        expect(node.innerHTML.toLowerCase()).not.toContain(note.id)
        expect(node.querySelector('.sn-note-fingerprint')?.textContent).toBe(`AES-GCM · ${label}`)
      }
    }
  })
})
