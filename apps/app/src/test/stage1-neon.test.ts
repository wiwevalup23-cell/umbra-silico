// @vitest-environment node
import { readFileSync } from 'node:fs'
import { ESLint } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'

describe('stage 1 neon: N2 document image entry point & N3 deferred KaTeX CSS', () => {
  it('routes NoteImageGallery through the TipTap-free @/ui/document/images entry point', () => {
    const gallerySource = readFileSync(
      'src/ui/components/notes/NoteImageGallery.tsx',
      'utf8',
    )
    const imagesEntrySource = readFileSync('src/ui/document/images.ts', 'utf8')
    const documentBarrelSource = readFileSync('src/ui/document/index.ts', 'utf8')

    expect(gallerySource).toContain("from '@/ui/document/images'")
    expect(gallerySource).not.toMatch(/from ['"]@\/ui\/document['"]/)

    expect(imagesEntrySource).not.toMatch(/@tiptap|prosemirror|katex|rich-text/)
    expect(imagesEntrySource).toContain('./image-source-context')
    expect(imagesEntrySource).toContain('./use-image-source')

    // The full barrel re-exports from `./images` so there is only one context.
    expect(documentBarrelSource).toContain("from './images'")
  })

  const eslint = new ESLint({ cwd: process.cwd() })
  const uiPath = `${process.cwd()}/src/ui/components/notes/__boundary_allowed_check.ts`
  beforeAll(async () => {
    // Resolve the actual project plugins once and fail if this probe is ignored.
    expect(await eslint.calculateConfigForFile(uiPath)).toBeDefined()
  })

  it('allows ui -> document/images.ts in ESLint while keeping document internals closed', async () => {
    const allowedResult = await eslint.lintText(
      "import { ImageSourceContext, useImageSource } from '@/ui/document/images'\nexport const ok = [ImageSourceContext, useImageSource]\n",
      { filePath: uiPath },
    )
    const allowedBoundaryErrors = allowedResult[0]!.messages.filter(
      (message) => message.ruleId === 'boundaries/dependencies',
    )
    expect(allowedBoundaryErrors).toEqual([])

    for (const forbiddenSpecifier of [
      '@/ui/document/rich-text',
      '@/ui/document/image-source-context',
      '@/ui/document/use-image-source',
    ]) {
      const blockedResult = await eslint.lintText(
        `import * as internal from '${forbiddenSpecifier}'\nexport const leak = internal\n`,
        { filePath: `${process.cwd()}/src/ui/components/notes/__boundary_blocked_check.ts` },
      )
      const boundaryErrors = blockedResult[0]!.messages.filter(
        (message) => message.ruleId === 'boundaries/dependencies',
      )
      expect(
        { forbiddenSpecifier, count: boundaryErrors.length },
      ).toEqual({
        forbiddenSpecifier,
        count: 1,
      })
    }
  })

  it('defers KaTeX CSS from main.tsx into both lazy editor and chat entry points', () => {
    const mainSource = readFileSync('src/main.tsx', 'utf8')
    const editorBarrelSource = readFileSync('src/ui/editor/index.ts', 'utf8')
    const chatBarrelSource = readFileSync('src/ui/components/chat/index.ts', 'utf8')

    expect(mainSource).not.toContain('katex/dist/katex.min.css')
    expect(editorBarrelSource).toContain("import 'katex/dist/katex.min.css'")
    expect(chatBarrelSource).toContain("import 'katex/dist/katex.min.css'")
  })
})
