import type { NoteRepository } from '@/repository/contracts'
import type { RemoteNoteChange } from '@/shared/contracts'
import { decideRemoteChange, extractRemoteNote, type ConflictClock } from '@/sync/conflict-policy'
import type { SupabaseRemoteGateway } from '@/sync/supabase'

export type RemotePullResult = {
  applied: number
  changes: RemoteNoteChange[]
  conflicts: number
  nextRevision: number | null
  skipped: number
}

export type RemotePullDependencies = {
  clock: ConflictClock
  noteRepository: NoteRepository
  remoteGateway: SupabaseRemoteGateway
}

export async function applyRemoteChange({
  change,
  clock,
  noteRepository,
}: {
  change: RemoteNoteChange
  clock: ConflictClock
  noteRepository: NoteRepository
}): Promise<'applied' | 'conflict' | 'skipped'> {
  const remote = extractRemoteNote(change)
  // Device IDs can coincide across installations. Only an operation retained
  // for this note proves that an incoming snapshot is our own echo.
  if (remote?.lastOpId && await noteRepository.markOpSynced(
    remote.lastOpId, change.serverRevision, change.noteId,
  )) {
    return 'skipped'
  }

  let local = await noteRepository.getNote(change.noteId)
  for (let attempt = 0; attempt < 4; attempt++) {
    const decision = decideRemoteChange(local, change, clock, remote)
    if (decision.action === 'skip') return 'skipped'
    if (decision.action === 'apply') {
      if (await noteRepository.applyRemoteChange(change, local)) return 'applied'
    } else if (local && await noteRepository.markConflict(change.noteId, decision.conflict, change, local)) {
      return 'conflict'
    }
    // The note changed between the read and the queued write. A concurrent
    // purge wins, otherwise classify the fresh revision again.
    local = await noteRepository.getNote(change.noteId)
    if (!local) return 'skipped'
  }
  // Leave the pull cursor unchanged if an active writer keeps winning.
  throw new Error('Note changed repeatedly during sync. Retry on the next pull.')
}

export async function pullRemoteChanges({
  clock,
  limit = 500,
  noteRepository,
  remoteGateway,
  shouldContinue = () => true,
  sinceRevision,
}: RemotePullDependencies & {
  limit?: number
  shouldContinue?: () => boolean
  sinceRevision: number
}): Promise<RemotePullResult> {
  const changes = await remoteGateway.pullSince(sinceRevision, limit)
  let applied = 0
  let conflicts = 0
  let skipped = 0
  let nextRevision: number | null = null

  for (const change of changes) {
    if (!shouldContinue()) break
    const result = await applyRemoteChange({
      change,
      clock,
      noteRepository,
    })

    if (result === 'applied') {
      applied += 1
    } else if (result === 'conflict') {
      conflicts += 1
    } else {
      skipped += 1
    }

    nextRevision = Math.max(nextRevision ?? 0, change.serverRevision)
  }

  // A push or realtime event may leap over unseen rows. Only an ordered
  // pull can advance the durable cursor without creating a gap.
  if (nextRevision !== null) await noteRepository.setLastServerRevision(nextRevision)

  return {
    applied,
    changes,
    conflicts,
    nextRevision,
    skipped,
  }
}
