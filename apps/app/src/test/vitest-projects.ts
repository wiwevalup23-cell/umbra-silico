import { configDefaults } from 'vitest/config'

// Each of these suites starts a real build / linter, creates local vaults,
// or drives full editor and chat workspaces in jsdom. Contention between them
// can time out an active React act() and contaminate the following cases.
// Both projects use the same list so each file runs once, with its original
// environment and timeout. Lightweight unit tests keep the CLI worker limit.
const integration = [
  'stage1-1-pwa.test.ts',
  'stage1-neon.test.ts',
  'stage1-core.test.ts',
  'stage9-privacy.test.ts',
  'image-repository.test.ts',
  'backup.test.ts',
  'lock-recovery-key.integration.test.tsx',
  'recovery-key.test.ts',
  'crypto-service.test.ts',
  'note-repository.test.ts',
  'note-search.test.ts',
  'stage6-dexie.test.ts',
  'stage7-dexie.test.ts',
  'stage7-exchange.test.ts',
  'stage7-sqlite.test.ts',
  'stage7-chat-feed.test.tsx',
  'stage1-1-neon.test.tsx',
  'stage9-interface.test.tsx',
  'ui-shell.test.tsx',
  'desktop-stage2.test.tsx',
  'editor-audit-regressions.test.tsx',
  'editor-incoming-document.test.tsx',
  'p3-images-ux.test.tsx',
  'stage3-subscriptions.test.tsx',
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
