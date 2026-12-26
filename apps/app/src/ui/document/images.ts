/**
 * TipTap-free public entry point for the shared image resolver context and hook.
 *
 * Eagerly loaded UI surfaces such as the note photo gallery import from here
 * instead of `@/ui/document`, keeping one shared `ImageSourceContext` across
 * gallery, chat and editor without pulling TipTap and ProseMirror into the
 * initial entry bundle.
 */
export { ImageSourceContext } from './image-source-context'
export { useImageSource, type ImageSourceState } from './use-image-source'
