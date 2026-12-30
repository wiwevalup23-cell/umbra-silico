import { configDefaults } from 'vitest/config'

// Each of these suites starts a real build / linter, creates local vaults,
// or drives full editor and chat workspaces in jsdom. Contention between them
// can time out an active React act() and contaminate the following cases.
// Keep a single inventory: the second project receives exactly the files
// assigned away from the general pool, with the same environments and limits.
const integration = [
  'stage1-1-pwa.test.ts',
  'stage1-neon.test.ts',
  'stage1-core.test.ts',
  'stage9-privacy.test.ts',
  'image-repository.test.ts',
  'backup.test.ts',
  'lock-recovery-key.integration.test.tsx',
  'stage7-exchange.test.ts',
  'stage7-sqlite.test.ts',
  'stage7-chat-feed.test.tsx',
  'stage1-1-neon.test.tsx',
  'stage9-interface.test.tsx',
  'ui-shell.test.tsx',
  'desktop-stage2.test.tsx',
  'editor-audit-regressions.test.tsx',
  'stage10-list-change.test.ts',
  'stage10-startup-editor.test.tsx',
].map(file => 'src/test/' + file)

export const testProjects = [
  {
    extends: true as const,
    test: {
      name: 'integration',
      include: integration,
      fileParallelism: false,
      sequence: { groupOrder: 1 },
    },
  },
  {
    extends: true as const,
    test: {
      name: 'standard',
      exclude: [...configDefaults.exclude, ...integration],
      sequence: { groupOrder: 2 },
    },
  },
]
