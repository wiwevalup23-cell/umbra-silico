import type { Editor } from '@tiptap/core'
import { redoDepth, undoDepth } from '@tiptap/pm/history'
import { useEditorState } from '@tiptap/react'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { placeAnchoredMenu } from './anchored-menu'
import {
  blockFirstLineIndentMax,
  blockFirstLineIndentMin,
  blockLineHeightMax,
  blockLineHeightMin,
  blockMarginValues,
  defaultBlockLayout,
  defaultPageFooterOffset,
  defaultPageHeaderOffset,
  defaultPageLayout,
  defaultPageSideMargin,
  getPageLayout,
  getSelectedBlockLayout,
  pageOffsetMax,
  pageOffsetMin,
  pageSideMarginMax,
  pageSideMarginMin,
  textAlignValues,
  type MathKind,
} from '../extensions'
import {
  editorFontOptions,
  editorHighlightOptions,
  editorTextSizeOptions,
} from '@/ui/document'
import { turnInto } from '../turn-into'
import { CompassIcon } from '@/ui/icons/compass/CompassIcon'
import { UiIcon } from '@/ui/icons/ui/UiIcon'
import { useTranslation } from '@/ui/i18n/use-translation'
import {
  LayoutNumberField,
  MenuButton,
  TextAlignmentGlyph,
  ToolbarButton,
} from './controls'

export type EditorToolbarProps = {
  toolbarRef?: RefObject<HTMLDivElement | null>
  mobileViewportRef?: RefObject<HTMLElement | null>
  editor: Editor | null
  onInsertImage?: (() => void) | null
  onOpenMath: (kind: MathKind) => void
}

type EditorToolsPanel = 'blocks' | 'insert' | 'page' | 'table'

const editorToolsPanelIds: Record<EditorToolsPanel, string> = {
  blocks: 'sn-editor-block-settings',
  insert: 'sn-editor-insert',
  page: 'sn-editor-page-settings',
  table: 'sn-editor-table-settings',
}

type AnchoredMenuBinding = {
  align: 'end' | 'start'
  /** The control the menu belongs to. */
  anchorRef: RefObject<HTMLElement | null>
  /** The toolbar row the menu hangs from. */
  barRef: RefObject<HTMLElement | null>
  heightCap: number
  maxWidth: number
  /** The menu itself, once drawn, so its own height can be measured. */
  menuRef: RefObject<HTMLElement | null>
  /** Which menu is open, or `null` for none. Changing it re-places. */
  openKey: string | null
  mobileViewportRef?: RefObject<HTMLElement | null>
  tableEditor?: Editor | null
}

/**
 * Pins a portalled menu to its control, and keeps it pinned while the page
 * moves under it.
 *
 * The menus are drawn into the body because the toolbar scrolls horizontally
 * and so clips them (see `anchored-menu`), and anything drawn against the
 * viewport has to be told when the viewport stops agreeing with it.
 */
function useAnchoredMenu({
  align,
  anchorRef,
  barRef,
  heightCap,
  maxWidth,
  menuRef,
  openKey,
  tableEditor,
  mobileViewportRef,
}: AnchoredMenuBinding): CSSProperties | null {
  const [style, setStyle] = useState<CSSProperties | null>(null)

  useLayoutEffect(() => {
    if (!openKey) {
      setStyle(null)
      return
    }

    function place() {
      const anchor = anchorRef.current

      if (!anchor) {
        return
      }

      const anchorRect = anchor.getBoundingClientRect()
      const node = tableEditor?.view.domAtPos(tableEditor.state.selection.from).node
      const cell = (node instanceof Element ? node : node?.parentElement)?.closest('td, th')
      // The mobile editor viewport ends at the top of the navigation bar.
      const viewport = cell ? mobileViewportRef?.current?.getBoundingClientRect() : null
      const mobile = viewport && viewport.height > 0
      const placement = placeAnchoredMenu({
        align,
        anchor: anchorRect,
        avoid: cell?.getBoundingClientRect(),
        bar: barRef.current?.getBoundingClientRect() ?? anchorRect,
        contentHeight: menuRef.current?.scrollHeight ?? heightCap,
        maxHeight: Math.min(heightCap, window.innerHeight * 0.72),
        maxWidth: mobile ? window.innerWidth : maxWidth,
        viewport: { height: mobile ? viewport.bottom : window.innerHeight, width: window.innerWidth },
      })

      setStyle({
        ...(tableEditor && { '--sn-cell-menu-top': `${placement.top}px` }),
        left: placement.left,
        maxHeight: placement.maxHeight,
        top: placement.top,
        visibility: 'visible',
        width: placement.width,
      })
    }

    place()
    window.addEventListener('resize', place)
    // Captured, because what scrolls is the editor's own pane, not the window.
    document.addEventListener('scroll', place, true)

    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
    }
  }, [align, anchorRef, barRef, heightCap, maxWidth, menuRef, openKey, tableEditor, mobileViewportRef])

  return style
}

export function EditorToolbar({
  editor,
  toolbarRef: externalToolbarRef,
  mobileViewportRef,
  onInsertImage = null,
  onOpenMath,
}: EditorToolbarProps) {
  const { t } = useTranslation()
  const [isHighlightMenuOpen, setIsHighlightMenuOpen] = useState(false)
  // One "more tools" drawer held every aspect at once, so finding a table
  // command meant reading past the block ones. Each aspect gets its own panel.
  const [openPanel, setOpenPanel] = useState<EditorToolsPanel | null>(null)
  const highlightMenuRef = useRef<HTMLDivElement>(null)
  const highlightPanelRef = useRef<HTMLDivElement>(null)
  const ownToolbarRef = useRef<HTMLDivElement>(null)
  const toolbarRef = externalToolbarRef ?? ownToolbarRef
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const toolsMenuRef = useRef<HTMLDivElement>(null)
  const focusedPanelRef = useRef<EditorToolsPanel | null>(null)
  const panelTriggerRef = useRef<HTMLElement | null>(null)
  const state = useEditorState({
    editor,
    // Runs on every transaction, caret moves included. `isActive` is a cheap
    // read of the selection; `can()` is not — it builds a chainable state and
    // dry-runs the whole command. So the nine `can()` calls here cost about
    // 0.6 ms per transaction while all sixteen `isActive` calls together cost
    // 0.006 ms, and the sixteen are not what is worth avoiding.
    selector: ({ editor: currentEditor }) => {
      // The seven answers below are read in one place only — the table panel —
      // so while it is shut they are computed for nobody. Gating on the panel
      // rather than on `isActive('table')` is also the only gate that cannot
      // change an answer: a selection dragged from the paragraph above into a
      // table reports `isActive('table') === false` while the commands
      // themselves still apply, so that cheaper-looking gate would have
      // greyed out buttons that today work.
      const canProbeTable = currentEditor && openPanel === 'table'

      return {
        blockLayout: currentEditor
          ? getSelectedBlockLayout(currentEditor.state)
          : defaultBlockLayout,
        canAddTableColumn: canProbeTable ? currentEditor.can().addColumnAfter() : false,
        canAddTableRow: canProbeTable ? currentEditor.can().addRowAfter() : false,
        canDeleteTable: canProbeTable ? currentEditor.can().deleteTable() : false,
        canDeleteTableColumn: canProbeTable ? currentEditor.can().deleteColumn() : false,
        canDeleteTableRow: canProbeTable ? currentEditor.can().deleteRow() : false,
        canMergeCells: canProbeTable ? currentEditor.can().mergeCells() : false,
        canSplitCell: canProbeTable ? currentEditor.can().splitCell() : false,
        pageLayout: currentEditor ? getPageLayout(currentEditor.state) : defaultPageLayout,
        // `undo` refuses exactly when the history has no events to give back,
        // which is the number these read — without dry-running the command to
        // find it out.
        canRedo: currentEditor ? redoDepth(currentEditor.state) > 0 : false,
        canUndo: currentEditor ? undoDepth(currentEditor.state) > 0 : false,
        fontFamily: (currentEditor?.getAttributes('textStyle').fontFamily as string | undefined) ?? '',
        fontSize: (currentEditor?.getAttributes('textStyle').fontSize as string | undefined) ?? '',
        highlightColor:
          (currentEditor?.getAttributes('highlight').color as string | undefined) ?? '',
        isBlockquote: currentEditor?.isActive('blockquote') ?? false,
        isBold: currentEditor?.isActive('bold') ?? false,
        isBulletList: currentEditor?.isActive('bulletList') ?? false,
        isCallout: currentEditor?.isActive('callout') ?? false,
        isCode: currentEditor?.isActive('code') ?? false,
        isCodeBlock: currentEditor?.isActive('codeBlock') ?? false,
        isDetails: currentEditor?.isActive('details') ?? false,
        isHeading1: currentEditor?.isActive('heading', { level: 1 }) ?? false,
        isHeading2: currentEditor?.isActive('heading', { level: 2 }) ?? false,
        isItalic: currentEditor?.isActive('italic') ?? false,
        isOrderedList: currentEditor?.isActive('orderedList') ?? false,
        isStrike: currentEditor?.isActive('strike') ?? false,
        isTable: currentEditor?.isActive('table') ?? false,
        isTaskList: currentEditor?.isActive('taskList') ?? false,
      }
    },
  })
  const toolbarState = state ?? {
    blockLayout: defaultBlockLayout,
    canAddTableColumn: false,
    canAddTableRow: false,
    canDeleteTable: false,
    canDeleteTableColumn: false,
    canDeleteTableRow: false,
    canMergeCells: false,
    canSplitCell: false,
    pageLayout: defaultPageLayout,
    canRedo: false,
    canUndo: false,
    fontFamily: '',
    fontSize: '',
    highlightColor: '',
    isBlockquote: false,
    isBold: false,
    isBulletList: false,
    isCallout: false,
    isCode: false,
    isCodeBlock: false,
    isDetails: false,
    isHeading1: false,
    isHeading2: false,
    isItalic: false,
    isOrderedList: false,
    isStrike: false,
    isTable: false,
    isTaskList: false,
  }

  useEffect(() => {
    if (!isHighlightMenuOpen && !openPanel) {
      return
    }

    function handlePointerDown(event: PointerEvent) {
      // The palette is portalled out of the toolbar, so the control no longer
      // contains it. Asking only the control would count every click on a
      // swatch as a click outside and shut the menu before the swatch fired.
      if (
        !highlightMenuRef.current?.contains(event.target as Node) &&
        !highlightPanelRef.current?.contains(event.target as Node)
      ) {
        setIsHighlightMenuOpen(false)
      }

      if (
        !moreMenuRef.current?.contains(event.target as Node) &&
        !toolsMenuRef.current?.contains(event.target as Node)
      ) {
        setOpenPanel(null)
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        const trigger = openPanel ? panelTriggerRef.current : null

        setIsHighlightMenuOpen(false)
        setOpenPanel(null)

        if (openPanel === 'table' && editor?.isActive('table')) {
          editor.commands.focus(undefined, { scrollIntoView: false })
        } else if (trigger) {
          window.requestAnimationFrame(() => trigger.focus())
        }
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [editor, isHighlightMenuOpen, openPanel])

  const toolsMenuStyle = useAnchoredMenu({
    align: 'start',
    anchorRef: panelTriggerRef,
    barRef: toolbarRef,
    mobileViewportRef,
    heightCap: 680,
    maxWidth: 440,
    menuRef: toolsMenuRef,
    openKey: openPanel,
    tableEditor: openPanel === 'table' && toolbarState.isTable ? editor : null,
  })

  const highlightMenuStyle = useAnchoredMenu({
    align: 'start',
    anchorRef: highlightMenuRef,
    barRef: toolbarRef,
    heightCap: 320,
    maxWidth: 196,
    menuRef: highlightPanelRef,
    openKey: isHighlightMenuOpen ? 'marker' : null,
  })

  const isToolsMenuVisible = toolsMenuStyle?.visibility === 'visible'

  useEffect(() => {
    if (!openPanel) {
      focusedPanelRef.current = null
      return
    }

    if (isToolsMenuVisible && focusedPanelRef.current !== openPanel) {
      focusedPanelRef.current = openPanel
      toolsMenuRef.current?.focus()
    }
  }, [isToolsMenuVisible, openPanel])

  function insertTable() {
    // Tiptap selects the first cell as part of the insertion transaction.
    if (editor?.chain().focus().insertTable({ cols: 3, rows: 3, withHeaderRow: true }).run()) {
      setOpenPanel(null)
    }
  }

  function toggleToolsPanel(panel: EditorToolsPanel) {
    panelTriggerRef.current = document.querySelector<HTMLElement>(
      `[aria-controls="${editorToolsPanelIds[panel]}"]`,
    )

    setOpenPanel((current) => (current === panel ? null : panel))
    setIsHighlightMenuOpen(false)
  }

  const selectedFontFamily = editorFontOptions.some(
    (option) => option.value === toolbarState.fontFamily,
  )
    ? toolbarState.fontFamily
    : ''
  const selectedFontSize = editorTextSizeOptions.some(
    (option) => option.value === toolbarState.fontSize,
  )
    ? toolbarState.fontSize
    : ''

  return (
    <div
      aria-label={t('editor.toolbar')}
      className="sn-editor-toolbar"
      ref={toolbarRef}
      role="toolbar"
    >
      <div
        aria-label={t('editor.groupTypography')}
        className="sn-editor-toolbar__group sn-editor-toolbar__group--typography"
        role="group"
      >
        <label className="sn-editor-format-field sn-select">
          <span className="sn-sr-only">{t('editor.fontFamily')}</span>
          <select
            aria-label={t('editor.fontFamily')}
            disabled={!editor}
            onChange={(event) => {
              const fontFamily = event.target.value

              if (!editor) return

              const chain = editor.chain().focus()

              if (fontFamily) chain.setFontFamily(fontFamily).run()
              else chain.unsetFontFamily().run()
            }}
            style={{ fontFamily: selectedFontFamily || undefined }}
            value={selectedFontFamily}
          >
            {editorFontOptions.map((option) => (
              <option key={option.label} value={option.value}>
                {/* Typeface names are proper nouns; only "no choice" is copy. */}
                {option.value === '' ? t('editor.fontDefault') : option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sn-editor-format-field sn-editor-format-field--size sn-select">
          <span className="sn-sr-only">{t('editor.fontSize')}</span>
          <select
            aria-label={t('editor.fontSize')}
            disabled={!editor}
            onChange={(event) => {
              const fontSize = event.target.value

              if (!editor) return

              const chain = editor.chain().focus()

              if (fontSize) chain.setFontSize(fontSize).run()
              else chain.unsetFontSize().run()
            }}
            value={selectedFontSize}
          >
            {editorTextSizeOptions.map((option) => (
              <option key={option.label} value={option.value}>
                {option.value === '' ? t('editor.fontAuto') : option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <span className="sn-editor-toolbar__divider" aria-hidden="true" />

      <div className="sn-editor-toolbar__group" aria-label={t('editor.groupFormatting')} role="group">
        <ToolbarButton
          disabled={!editor}
          label={t('editor.bold')}
          onPress={() => editor?.chain().focus().toggleBold().run()}
          pressed={toolbarState.isBold}
        >
          <CompassIcon name="bold" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.italic')}
          onPress={() => editor?.chain().focus().toggleItalic().run()}
          pressed={toolbarState.isItalic}
        >
          <CompassIcon name="italic" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.strike')}
          secondary
          onPress={() => editor?.chain().focus().toggleStrike().run()}
          pressed={toolbarState.isStrike}
        >
          <CompassIcon name="strikethrough" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.inlineCode')}
          secondary
          onPress={() => editor?.chain().focus().toggleCode().run()}
          pressed={toolbarState.isCode}
        >
          <CompassIcon name="code" />
        </ToolbarButton>
        <div className="sn-editor-highlight-control" ref={highlightMenuRef}>
          <ToolbarButton
            disabled={!editor}
            label={t('editor.markerColor')}
            onPress={() => {
              setIsHighlightMenuOpen((isOpen) => !isOpen)
              setOpenPanel(null)
            }}
            pressed={Boolean(toolbarState.highlightColor)}
          >
            <span
              aria-hidden="true"
              className="sn-editor-highlight-symbol"
              style={
                {
                  '--sn-editor-highlight': toolbarState.highlightColor || '#f3df84',
                } as CSSProperties
              }
            >
              A
            </span>
          </ToolbarButton>
          {isHighlightMenuOpen ? createPortal(
            <div
              aria-label={t('editor.markerColors')}
              className="sn-editor-highlight-menu sn-menu"
              ref={highlightPanelRef}
              role="menu"
              style={highlightMenuStyle ?? { visibility: 'hidden' }}
            >
              <span className="sn-menu__group">{t('editor.marker')}</span>
              <div className="sn-editor-highlight-menu__swatches">
                {editorHighlightOptions.map((option) => (
                  <button
                    aria-label={t(option.labelKey)}
                    className="sn-editor-highlight-swatch"
                    data-active={toolbarState.highlightColor === option.color}
                    key={option.color}
                    onClick={() => {
                      editor?.chain().focus().setHighlight({ color: option.color }).run()
                      setIsHighlightMenuOpen(false)
                    }}
                    style={{ backgroundColor: option.color }}
                    title={t(option.labelKey)}
                    type="button"
                  />
                ))}
              </div>
              <div className="sn-menu__sep" role="separator" />
              <button
                className="sn-editor-highlight-menu__clear sn-menu-item"
                disabled={!toolbarState.highlightColor}
                onClick={() => {
                  editor?.chain().focus().unsetHighlight().run()
                  setIsHighlightMenuOpen(false)
                }}
                type="button"
              >
                <span className="sn-menu-item__label">{t('editor.markerClear')}</span>
              </button>
            </div>,
            document.body,
          ) : null}
        </div>
      </div>
      <span className="sn-editor-toolbar__divider" aria-hidden="true" />

      <div className="sn-editor-toolbar__group" aria-label={t('editor.groupStructure')} role="group">
        <ToolbarButton
          disabled={!editor}
          label={t('editor.heading1')}
          onPress={() => editor?.chain().focus().toggleHeading({ level: 1 }).run()}
          pressed={toolbarState.isHeading1}
        >
          <CompassIcon name="heading1" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.heading2')}
          secondary
          onPress={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
          pressed={toolbarState.isHeading2}
        >
          <CompassIcon name="heading2" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.blockquote')}
          secondary
          onPress={() => editor?.chain().focus().toggleBlockquote().run()}
          pressed={toolbarState.isBlockquote}
        >
          <CompassIcon name="quote" />
        </ToolbarButton>
        {onInsertImage ? (
          <ToolbarButton
            disabled={!editor}
            label={t('editor.insertImage')}
            onPress={onInsertImage}
          >
            <CompassIcon name="image" />
          </ToolbarButton>
        ) : null}
        <ToolbarButton
          disabled={!editor}
          label={t('editor.insertEquation')}
          onPress={() => onOpenMath('block')}
        >
          <span aria-hidden="true" className="sn-editor-tool-label sn-editor-tool-label--math">
            ∑
          </span>
        </ToolbarButton>
      </div>
      <span className="sn-editor-toolbar__divider" aria-hidden="true" />

      <div className="sn-editor-toolbar__group" aria-label={t('editor.groupLists')} role="group">
        <ToolbarButton
          disabled={!editor}
          label={t('editor.bulletList')}
          onPress={() => editor?.chain().focus().toggleBulletList().run()}
          pressed={toolbarState.isBulletList}
        >
          <CompassIcon name="bulletList" />
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor}
          label={t('editor.orderedList')}
          secondary
          onPress={() => editor?.chain().focus().toggleOrderedList().run()}
          pressed={toolbarState.isOrderedList}
        >
          <CompassIcon name="numberedList" />
        </ToolbarButton>
      </div>
      <span className="sn-editor-toolbar__divider" aria-hidden="true" />

      <div
        className="sn-editor-toolbar__group sn-editor-toolbar__group--more"
        ref={moreMenuRef}
      >
        <ToolbarButton
          controls={editorToolsPanelIds.page}
          disabled={!editor}
          expanded={openPanel === 'page'}
          label={t('editor.pagePanel')}
          onPress={() => toggleToolsPanel('page')}
          pressed={openPanel === 'page'}
        >
          <span className="sn-editor-tool-caption"><CompassIcon name="pageLayout" />{t('editor.pagePanel')}</span>
        </ToolbarButton>
        <ToolbarButton
          controls={editorToolsPanelIds.insert}
          disabled={!editor}
          expanded={openPanel === 'insert'}
          label={t('editor.insertPanel')}
          onPress={() => toggleToolsPanel('insert')}
          pressed={openPanel === 'insert'}
        >
          <span className="sn-editor-tool-caption"><UiIcon className="sn-icon sn-icon--16" name="plus" />{t('editor.insertPanel')}</span>
        </ToolbarButton>
        <ToolbarButton
          controls={editorToolsPanelIds.blocks}
          disabled={!editor}
          expanded={openPanel === 'blocks'}
          label={t('editor.blocksPanel')}
          onPress={() => toggleToolsPanel('blocks')}
          pressed={openPanel === 'blocks'}
        >
          <span className="sn-editor-tool-caption"><CompassIcon name="callout" />{t('editor.blocksPanel')}</span>
        </ToolbarButton>
        <ToolbarButton
          controls={editorToolsPanelIds.table}
          disabled={!editor}
          expanded={openPanel === 'table'}
          label={t('editor.tablePanel')}
          onPress={() => toggleToolsPanel('table')}
          pressed={openPanel === 'table'}
        >
          <span className="sn-editor-tool-caption"><CompassIcon name="table" />{t('editor.tablePanel')}</span>
        </ToolbarButton>

        {openPanel === 'blocks' ? createPortal(
          <div
            aria-label={t('editor.blocksPanel')}
            className="sn-editor-tools-menu sn-editor-tools-menu--blocks sn-editor-tools-menu--floating sn-menu"
            id={editorToolsPanelIds.blocks}
            ref={toolsMenuRef}
            role="dialog"
            style={toolsMenuStyle ?? { visibility: 'hidden' }}
            tabIndex={-1}
          >
            <p className="sn-editor-tools-menu__hint">{t('editor.blockSettingsHint')}</p>
            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupFormatting')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="strikethrough" />}
                  label={t('editor.strike')}
                  onPress={() => editor?.chain().focus().toggleStrike().run()}
                  pressed={toolbarState.isStrike}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="code" />}
                  label={t('editor.inlineCode')}
                  onPress={() => editor?.chain().focus().toggleCode().run()}
                  pressed={toolbarState.isCode}
                />
              </div>
            </div>
            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupLayout')}</span>
              <div className="sn-editor-tools-menu__row sn-editor-tools-menu__row--alignment">
                {textAlignValues.map((alignment) => (
                  <MenuButton
                    disabled={!editor}
                    icon={<TextAlignmentGlyph alignment={alignment} />}
                    key={alignment}
                    label={t(`editor.align${alignment[0].toUpperCase()}${alignment.slice(1)}` as 'editor.alignLeft')}
                    onPress={() => {
                      editor?.commands.setBlockTextAlign(alignment)
                    }}
                    pressed={toolbarState.blockLayout.textAlign === alignment}
                  />
                ))}
              </div>
            </div>

            <details className="sn-editor-advanced sn-disclosure">
              <summary>{t('editor.advancedLayout', {
                line: toolbarState.blockLayout.blockLineHeight,
                indent: toolbarState.blockLayout.blockFirstLineIndent,
              })}</summary>
            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.lineSpacing')}</span>
              <div className="sn-editor-layout-presets sn-seg">
                {/* Even 0.2 steps. The old ladder wasted a slot on 1.45 and
                    1.5 — three per cent apart, indistinguishable — and offered
                    1.0, at which body lines touch. */}
                {[1.2, 1.4, 1.6, 1.8, 2].map((lineHeight) => (
                  <button
                    className="sn-editor-layout-preset sn-seg__item"
                    data-active={toolbarState.blockLayout.blockLineHeight === lineHeight}
                    disabled={!editor}
                    key={lineHeight}
                    onClick={() => editor?.commands.setBlockLineHeight(lineHeight)}
                    type="button"
                  >
                    {lineHeight}
                  </button>
                ))}
              </div>
              <LayoutNumberField
                disabled={!editor}
                label={t('editor.customValue')}
                max={blockLineHeightMax}
                min={blockLineHeightMin}
                onCommit={(value) => editor?.commands.setBlockLineHeight(value)}
                step={0.05}
                unit="×"
                value={toolbarState.blockLayout.blockLineHeight}
              />
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.paragraphSpacing')}</span>
              <div className="sn-editor-layout-presets sn-seg">
                {blockMarginValues.map((margin) => (
                  <button
                    className="sn-editor-layout-preset sn-seg__item"
                    data-active={toolbarState.blockLayout.blockMargin === margin}
                    disabled={!editor}
                    key={margin}
                    onClick={() => editor?.commands.setBlockMargin(margin)}
                    type="button"
                  >
                    {t(`editor.spacing${margin[0].toUpperCase()}${margin.slice(1)}` as 'editor.spacingTight')}
                  </button>
                ))}
              </div>
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.firstLineIndent')}</span>
              <div className="sn-editor-layout-presets sn-seg">
                {([
                  ['editor.indentNone', 0],
                  ['editor.indentSmall', 24],
                  ['editor.indentLarge', 40],
                ] as const).map(([labelKey, indent]) => (
                  <button
                    className="sn-editor-layout-preset sn-seg__item"
                    data-active={toolbarState.blockLayout.blockFirstLineIndent === indent}
                    disabled={!editor}
                    key={labelKey}
                    onClick={() => editor?.commands.setBlockFirstLineIndent(indent)}
                    type="button"
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
              <LayoutNumberField
                disabled={!editor}
                label={t('editor.customValue')}
                max={blockFirstLineIndentMax}
                min={blockFirstLineIndentMin}
                onCommit={(value) => editor?.commands.setBlockFirstLineIndent(value)}
                unit={t('editor.pixels')}
                value={toolbarState.blockLayout.blockFirstLineIndent}
              />
            </div>

            </details>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupText')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="quote" />}
                  label={t('editor.paragraph')}
                  onPress={() => { if (editor) turnInto(editor, 'paragraph') }}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="heading1" />}
                  label={t('editor.heading1')}
                  onPress={() => { if (editor) turnInto(editor, 'heading1') }}
                  pressed={toolbarState.isHeading1}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="heading2" />}
                  label={t('editor.heading2')}
                  onPress={() => { if (editor) turnInto(editor, 'heading2') }}
                  pressed={toolbarState.isHeading2}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<span aria-hidden="true">H3</span>}
                  label={t('editor.heading3')}
                  onPress={() => { if (editor) turnInto(editor, 'heading3') }}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="quote" />}
                  label={t('editor.blockquote')}
                  onPress={() => { if (editor) turnInto(editor, 'blockquote') }}
                  pressed={toolbarState.isBlockquote}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="code" />}
                  label={t('editor.codeBlock')}
                  onPress={() => { if (editor) turnInto(editor, 'codeBlock') }}
                  pressed={toolbarState.isCodeBlock}
                />
              </div>
            </div>

          </div>,
          document.body,
        ) : null}

        {openPanel === 'insert' ? createPortal(
          <div
            aria-label={t('editor.insertPanel')}
            className="sn-editor-tools-menu sn-editor-tools-menu--floating sn-menu"
            id={editorToolsPanelIds.insert}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('button')) setOpenPanel(null)
            }}
            ref={toolsMenuRef}
            role="dialog"
            style={toolsMenuStyle ?? { visibility: 'hidden' }}
            tabIndex={-1}
          >
            <p className="sn-editor-tools-menu__hint">{t('editor.insertHint')}</p>
            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupLists')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="bulletList" />}
                  label={t('editor.bulletList')}
                  onPress={() => { if (editor) turnInto(editor, 'bulletList') }}
                  pressed={toolbarState.isBulletList}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="numberedList" />}
                  label={t('editor.orderedList')}
                  onPress={() => { if (editor) turnInto(editor, 'orderedList') }}
                  pressed={toolbarState.isOrderedList}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="checkbox" />}
                  label={t('editor.todo')}
                  onPress={() => { if (editor) turnInto(editor, 'taskList') }}
                  pressed={toolbarState.isTaskList}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="toggle" />}
                  label={t('editor.toggle')}
                  onPress={() => { if (editor) turnInto(editor, 'toggle') }}
                  pressed={toolbarState.isDetails}
                />
              </div>
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupInsert')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="callout" />}
                  label={t('editor.callout')}
                  onPress={() => { if (editor) turnInto(editor, 'callout') }}
                  pressed={toolbarState.isCallout}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<CompassIcon name="divider" />}
                  label={t('editor.insertDivider')}
                  onPress={() => editor?.chain().focus().setHorizontalRule().run()}
                />
                <MenuButton
                  disabled={!editor || !onInsertImage}
                  icon={<CompassIcon name="image" />}
                  label={t('editor.insertImage')}
                  onPress={() => onInsertImage?.()}
                />
                <MenuButton
                  disabled={!editor || toolbarState.isTable}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.insertTable')}
                  onPress={insertTable}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<span className="sn-editor-menu-button__glyph">∑</span>}
                  label={t('editor.inlineEquation')}
                  onPress={() => onOpenMath('inline')}
                />
                <MenuButton
                  disabled={!editor}
                  icon={<span className="sn-editor-menu-button__glyph">∑</span>}
                  label={t('editor.equationBlock')}
                  onPress={() => onOpenMath('block')}
                />
              </div>
            </div>
          </div>,
          document.body,
        ) : null}

        {openPanel === 'page' ? createPortal(
          <div
            aria-label={t('editor.pagePanel')}
            className="sn-editor-tools-menu sn-editor-tools-menu--page sn-editor-tools-menu--floating sn-menu"
            id={editorToolsPanelIds.page}
            ref={toolsMenuRef}
            role="dialog"
            style={toolsMenuStyle ?? { visibility: 'hidden' }}
            tabIndex={-1}
          >
            <p className="sn-editor-tools-menu__hint">{t('editor.pageSettingsHint')}</p>
            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.pageMargins')}</span>
              <div>
                <p className="sn-editor-tools-menu__hint">{t('editor.pageMarginsHint')}</p>
                <div className="sn-editor-layout-presets sn-seg">
                  {([
                    ['editor.marginNarrow', 48, 40, 72],
                    [
                      'editor.marginNormal',
                      defaultPageSideMargin,
                      defaultPageHeaderOffset,
                      defaultPageFooterOffset,
                    ],
                    ['editor.marginWide', 96, 72, 112],
                  ] as const).map(([labelKey, side, top, bottom]) => (
                    <button
                      className="sn-editor-layout-preset sn-seg__item"
                      data-active={
                        toolbarState.pageLayout.pageSideMargin === side &&
                        toolbarState.pageLayout.pageHeaderOffset === top &&
                        toolbarState.pageLayout.pageFooterOffset === bottom
                      }
                      disabled={!editor}
                      key={labelKey}
                      onClick={() => {
                        editor?.commands.setPageLayout({
                          pageFooterOffset: bottom,
                          pageHeaderOffset: top,
                          pageSideMargin: side,
                        })
                      }}
                      type="button"
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.customMargins')}</span>
              <div className="sn-editor-page-settings">
                <LayoutNumberField
                  disabled={!editor}
                  label={t('editor.marginHorizontal')}
                  max={pageSideMarginMax}
                  min={pageSideMarginMin}
                  onCommit={(value) => editor?.commands.setPageSideMargin(value)}
                  unit={t('editor.pixels')}
                  value={toolbarState.pageLayout.pageSideMargin}
                />
                <LayoutNumberField
                  disabled={!editor}
                  label={t('editor.marginTop')}
                  max={pageOffsetMax}
                  min={pageOffsetMin}
                  onCommit={(value) => editor?.commands.setPageHeaderOffset(value)}
                  unit={t('editor.pixels')}
                  value={toolbarState.pageLayout.pageHeaderOffset}
                />
                <LayoutNumberField
                  disabled={!editor}
                  label={t('editor.marginBottom')}
                  max={pageOffsetMax}
                  min={pageOffsetMin}
                  onCommit={(value) => editor?.commands.setPageFooterOffset(value)}
                  unit={t('editor.pixels')}
                  value={toolbarState.pageLayout.pageFooterOffset}
                />
              </div>
            </div>
          </div>,
          document.body,
        ) : null}

        {openPanel === 'table' ? createPortal(
          <div
            className={`sn-editor-tools-menu sn-editor-tools-menu--floating sn-menu${toolbarState.isTable ? ' sn-editor-tools-menu--cell' : ''}`}
            id={editorToolsPanelIds.table}
            ref={toolsMenuRef}
            role="menu"
            style={toolsMenuStyle ?? { visibility: 'hidden' }}
            tabIndex={-1}
          >
            {!toolbarState.isTable ? (
              <p className="sn-editor-tools-menu__empty">{t('editor.tableEmptyHint')}</p>
            ) : null}

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupTableRows')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor || !toolbarState.canAddTableRow}
                  icon={<UiIcon name="arrowUp" />}
                  label={t('editor.addRowBefore')}
                  onPress={() => editor?.chain().focus().addRowBefore().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canAddTableRow}
                  icon={<UiIcon name="arrowDown" />}
                  label={t('editor.addRowAfter')}
                  onPress={() => editor?.chain().focus().addRowAfter().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canDeleteTableRow}
                  icon={<UiIcon name="trash" />}
                  label={t('editor.deleteRow')}
                  onPress={() => editor?.chain().focus().deleteRow().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.isTable}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.toggleHeaderRow')}
                  onPress={() => editor?.chain().focus().toggleHeaderRow().run()}
                />
              </div>
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupTableColumns')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor || !toolbarState.canAddTableColumn}
                  icon={<UiIcon name="chevronLeft" />}
                  label={t('editor.addColumnBefore')}
                  onPress={() => editor?.chain().focus().addColumnBefore().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canAddTableColumn}
                  icon={<UiIcon name="chevronRight" />}
                  label={t('editor.addColumnAfter')}
                  onPress={() => editor?.chain().focus().addColumnAfter().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canDeleteTableColumn}
                  icon={<UiIcon name="trash" />}
                  label={t('editor.deleteColumn')}
                  onPress={() => editor?.chain().focus().deleteColumn().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.isTable}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.toggleHeaderColumn')}
                  onPress={() => editor?.chain().focus().toggleHeaderColumn().run()}
                />
              </div>
            </div>

            <div className="sn-editor-tools-menu__section" role="group">
              <span className="sn-editor-tools-menu__label sn-menu__group">{t('editor.groupTableCells')}</span>
              <div className="sn-editor-tools-menu__row">
                <MenuButton
                  disabled={!editor || !toolbarState.canMergeCells}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.mergeCells')}
                  onPress={() => editor?.chain().focus().mergeCells().run()}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canSplitCell}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.splitCell')}
                  onPress={() => editor?.chain().focus().splitCell().run()}
                />
                <MenuButton
                  disabled={!editor || toolbarState.isTable}
                  icon={<CompassIcon name="table" />}
                  label={t('editor.insertTable')}
                  onPress={insertTable}
                />
                <MenuButton
                  disabled={!editor || !toolbarState.canDeleteTable}
                  icon={<UiIcon name="trash" />}
                  label={t('editor.deleteTable')}
                  onPress={() => editor?.chain().focus().deleteTable().run()}
                />
              </div>
            </div>
          </div>,
          document.body,
        ) : null}
      </div>
      <span className="sn-editor-toolbar__divider" aria-hidden="true" />

      <div
        className="sn-editor-toolbar__group sn-editor-toolbar__group--history"
        aria-label={t('editor.groupHistory')}
        role="group"
      >
        <ToolbarButton
          disabled={!editor || !toolbarState.canUndo}
          label={t('editor.undo')}
          onPress={() => editor?.chain().focus().undo().run()}
        >
          <span className="sn-editor-tool-label">{t('editor.undo')}</span>
        </ToolbarButton>
        <ToolbarButton
          disabled={!editor || !toolbarState.canRedo}
          label={t('editor.redo')}
          onPress={() => editor?.chain().focus().redo().run()}
        >
          <span className="sn-editor-tool-label">{t('editor.redo')}</span>
        </ToolbarButton>
      </div>
    </div>
  )
}
