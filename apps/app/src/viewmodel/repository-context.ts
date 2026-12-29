import { createContext } from 'react'
import type { NoteId } from '@/shared/contracts'
import type { NoteRepository } from '@/repository/contracts'

export const StartupSelectionContext = createContext<Promise<NoteId | null> | undefined>(undefined)
export const RepositoryContext = createContext<NoteRepository | null>(null)
