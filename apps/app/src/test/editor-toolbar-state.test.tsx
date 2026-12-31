import { Editor, type JSONContent } from '@tiptap/core'
import { redoDepth, undoDepth } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNoteEditorExtensions } from '@/ui/editor/extensions'
import { EditorToolbar } from '@/ui/editor/toolbar/EditorToolbar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanupTasks: Array<() => void> = []

afterEach(() => {
  while (cleanupTasks.length > 0) {
    cleanupTasks.pop()?.()
  }
})

function documentWithTable(): JSONContent {
  return {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Before the table' }] },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H1' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H2' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }] },
            ],
          },
        ],
      },
    ],
  }
}

function mountToolbar(content: JSONContent = documentWithTable()) {
  const container = document.createElement('div')

  document.body.append(container)

  const editor = new Editor({
    content,
    extensions: createNoteEditorExtensions({ onEditMath: () => {} }),
  })
  const root = createRoot(container)

  act(() => {
    root.render(<EditorToolbar editor={editor} onOpenMath={() => {}} />)
  })

  cleanupTasks.push(() => {
    act(() => {
      root.unmount()
    })
    editor.destroy()
    container.remove()
  })

  return { container, editor }
}

function findTablePosition(editor: Editor): number {
  let tablePosition = -1

  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'table' && tablePosition === -1) {
      tablePosition = position
    }

    return true
  })

  return tablePosition
}

function openTablePanel(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Table"]',
  )

  expect(button).not.toBeNull()

  act(() => {
    button?.click()
  })
}

/** The table panel is portalled to the body, not into the toolbar. */
function tablePanelButton(label: string): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>(
    `.sn-editor-tools-menu button[aria-label="${label}"]`,
  )
}

describe('table insertion and keyboard focus', () => {
  it.each(['Insert', 'Table'])('closes %s and resumes editing in the selected cell', async (panel) => {
    const { container, editor } = mountToolbar({ type: 'doc', content: [{ type: 'paragraph' }] })
    const view = editor.view
    // Mount the real editing surface so jsdom can track focus. It has no layout.
    const host = view.dom.parentElement!
    document.body.append(host)
    view.dom.tabIndex = -1
    cleanupTasks.push(() => host.remove())
    view.setProps({ handleScrollToSelection: () => true })
    const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${panel}"]`)!.click())
    await act(async () => {
      tablePanelButton('Insert table')!.click()
      await nextFrame()
    })
    expect(document.querySelector('.sn-editor-tools-menu')).toBeNull()
    expect(document.activeElement).toBe(view.dom)
    expect(editor.state.selection.$from.index(2)).toBe(0)
    expect(editor.isActive('tableHeader')).toBe(true)

    act(() => {
      for (let count = 0; count < 2; count++) {
        view.dom.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', code: 'Tab', bubbles: true, cancelable: true,
        }))
      }
      editor.commands.insertContent('Third')
    })
    expect(view.dom.querySelectorAll('th')[2].textContent).toBe('Third')
    const before = editor.state.selection.from
    openTablePanel(container)
    expect(document.activeElement).toBe(document.getElementById('sn-editor-table-settings'))
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await nextFrame()
    })
    expect(document.querySelector('.sn-editor-tools-menu')).toBeNull()
    expect(document.activeElement).toBe(view.dom)
    expect(editor.state.selection.from).toBe(before)
  })
})

describe('what the toolbar asks the editor on every transaction', () => {
  it('does not dry-run the table commands while the table panel is shut', () => {
    const { editor } = mountToolbar()
    const can = vi.spyOn(editor, 'can')

    act(() => {
      editor.commands.setTextSelection(4)
    })

    // `can()` builds a chainable state and runs the whole command to answer,
    // which is why it is worth not asking. Nothing outside the table panel
    // reads those seven answers.
    expect(can).not.toHaveBeenCalled()
  })

  it('asks once the panel is open, because the answers are on screen', () => {
    const { container, editor } = mountToolbar()

    openTablePanel(container)

    const can = vi.spyOn(editor, 'can')

    act(() => {
      editor.commands.setTextSelection(findTablePosition(editor) + 5)
    })

    expect(can).toHaveBeenCalled()
  })

  it('enables the table controls for a caret inside a cell', () => {
    const { container, editor } = mountToolbar()

    act(() => {
      editor.commands.setTextSelection(findTablePosition(editor) + 5)
    })
    openTablePanel(container)

    expect(tablePanelButton('Row above')?.disabled).toBe(false)
    expect(tablePanelButton('Delete table')?.disabled).toBe(false)
  })

  it('leaves them disabled for a caret outside any table', () => {
    const { container, editor } = mountToolbar()

    act(() => {
      editor.commands.setTextSelection(2)
    })
    openTablePanel(container)

    expect(tablePanelButton('Row above')?.disabled).toBe(true)
    expect(tablePanelButton('Delete table')?.disabled).toBe(true)
  })

  it('still enables them for a selection dragged from outside into the table', () => {
    const { container, editor } = mountToolbar()
    const tablePosition = findTablePosition(editor)

    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 1, tablePosition + 5),
        ),
      )
    })
    openTablePanel(container)

    // This is the case that rules out the cheaper-looking gate: here
    // `isActive('table')` is false, yet the commands themselves apply. Gating
    // the probes on it would have greyed out controls that work.
    expect(editor.isActive('table')).toBe(false)
    expect(editor.can().addRowAfter()).toBe(true)
    expect(tablePanelButton('Row above')?.disabled).toBe(false)
  })
})

describe('the toolbar undo and redo state', () => {
  it('matches what the commands themselves would report', () => {
    const editor = new Editor({
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Start' }] }],
      },
      extensions: createNoteEditorExtensions({ onEditMath: () => {} }),
    })

    cleanupTasks.push(() => editor.destroy())

    function expectAgreement() {
      expect(undoDepth(editor.state) > 0).toBe(editor.can().undo())
      expect(redoDepth(editor.state) > 0).toBe(editor.can().redo())
    }

    // A fresh editor: nothing to undo, nothing to redo.
    expectAgreement()
    expect(undoDepth(editor.state) > 0).toBe(false)

    editor.commands.insertContent(' and more')
    expectAgreement()
    expect(undoDepth(editor.state) > 0).toBe(true)

    editor.commands.undo()
    expectAgreement()
    expect(redoDepth(editor.state) > 0).toBe(true)

    editor.commands.redo()
    expectAgreement()

    // Back to the bottom of the stack.
    editor.commands.undo()
    expectAgreement()
    expect(undoDepth(editor.state) > 0).toBe(false)
  })
})

describe('reaching the menus that hang off the toolbar', () => {
  function openMarkerPalette(container: HTMLElement) {
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Text marker color"]',
    )

    expect(button).not.toBeNull()

    act(() => {
      button?.click()
    })
  }

  it('draws the marker palette clear of the toolbar that would clip it', () => {
    const { container } = mountToolbar()

    openMarkerPalette(container)

    const palette = document.body.querySelector('.sn-editor-highlight-menu')

    expect(palette).not.toBeNull()

    // The toolbar scrolls horizontally, so it clips its own children. A
    // palette inside it is cut away whole: the button opens something that
    // cannot be seen or clicked, at any scroll offset.
    const toolbar = container.querySelector('.sn-editor-toolbar')

    expect(toolbar).not.toBeNull()
    expect(toolbar?.contains(palette as Node)).toBe(false)
  })

  it('keeps a click on a swatch from counting as a click outside', () => {
    const { container, editor } = mountToolbar({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Marked' }] }],
    })

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 7 })
    })

    openMarkerPalette(container)

    const swatch = document.body.querySelector<HTMLButtonElement>(
      '.sn-editor-highlight-menu .sn-editor-highlight-swatch',
    )

    expect(swatch).not.toBeNull()

    // The palette is portalled, so the control no longer contains it. The
    // dismiss handler has to know that, or the pointer press shuts the menu
    // and the swatch is gone before its click can land.
    act(() => {
      swatch?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })

    expect(document.body.querySelector('.sn-editor-highlight-menu')).not.toBeNull()

    act(() => {
      swatch?.click()
    })

    expect(editor.getAttributes('highlight').color).toBeTruthy()
  })
})


describe('compact toolbar command access', () => {
  it('keeps secondary formatting reachable through named menu commands', () => {
    const { container, editor } = mountToolbar({
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Format me' }] }],
    })
    act(() => editor.commands.setTextSelection({ from: 1, to: 10 }))
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Block settings"]')!
    expect(trigger.textContent).toContain('Block settings')
    act(() => trigger.click())
    const strike = document.body.querySelector<HTMLButtonElement>('.sn-editor-tools-menu button[aria-label="Strike"]')!
    expect(strike.textContent).toContain('Strike')
    act(() => strike.click())
    expect(editor.isActive('strike')).toBe(true)
    const code = document.body.querySelector<HTMLButtonElement>('.sn-editor-tools-menu button[aria-label="Inline code"]')!
    act(() => code.click())
    expect(editor.isActive('code')).toBe(true)
    expect(container.querySelector('button[aria-label="Ordered list"]')?.getAttribute('data-secondary')).toBe('true')
  })
})
