import type { NoteRepository } from '@/repository/contracts'
import type { SyncOperation } from '@/shared/contracts'
import type { SupabaseRemoteGateway } from '@/sync/supabase'

export type RemotePushResult = {
  operation: SyncOperation
  remoteRevision: number
}

export type RemotePushDependencies = {
  noteRepository: NoteRepository
  remoteGateway: SupabaseRemoteGateway
}

export async function pushOperation({
  noteRepository,
  operation,
  remoteGateway,
}: RemotePushDependencies & {
  operation: SyncOperation
}): Promise<RemotePushResult> {
  const remoteRevision = await remoteGateway.pushOperation(operation)
  // An ACK covers one operation. Earlier peer changes may still be unread.
  await noteRepository.markOpSynced(operation.opId, remoteRevision, operation.noteId)

  return {
    operation,
    remoteRevision,
  }
}
