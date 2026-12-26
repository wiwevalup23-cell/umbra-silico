/**
 * The note editor.
 *
 * This barrel is the module's only entry point — `boundaries/entry-point` and
 * `architecture.test.ts` both enforce it. Reach for a file inside `ui/editor/`
 * directly and the build fails, which is what keeps the editor swappable: the
 * workspace knows a component and six props, not TipTap.
 */

// KaTeX styles load on demand with the lazy editor chunk rather than blocking
// initial paint of the library shell.
import 'katex/dist/katex.min.css'

// The editing surface, and the contracts the app fulfils for it.
export { EditorShell, type EditorShellProps } from './EditorShell'
export type {
  EditorSaveFailure,
  EditorShellApi,
  ImportImageHandler,
  ImportedImageInfo,
} from './NoteEditor'
