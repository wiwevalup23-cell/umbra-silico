import type { FolderDeletion } from '@/local-store/contracts'
import type { SqlBindValue, SqlStatement } from '@/local-store/sqlite/sqlite-driver'

/**
 * The native driver executes the whole statement list in one transaction.
 * A CHECK constraint aborts it on a stale snapshot even though the driver
 * cannot return the individual row counts. Successful checks write no rows.
 */
export function requireSnapshot(predicate: string, bindValues: SqlBindValue[]): SqlStatement {
  return {
    query: `insert into snapshot_guard (stale) select 1 where (${predicate}) is not true`,
    bindValues,
  }
}

// Preparing hundreds of named slots dominates insertion on large restores.
// Bound each statement independently of the enclosing atomic transaction.
export function insertRows(prefix: string, rows: SqlBindValue[][]): SqlStatement[] {
  if (!rows.length) return []
  const statements: SqlStatement[] = []
  const size = Math.max(1, Math.floor(96 / rows[0].length))
  for (let start = 0; start < rows.length; start += size) {
    const batch = rows.slice(start, start + size)
    let index = 0
    const values = batch.map((row) => '(' + row.map(() => '$' + ++index).join(',') + ')')
    statements.push({ query: prefix + ' values ' + values.join(','), bindValues: batch.flat() })
  }
  return statements
}

export function moveChildren({ folder, children, moves, deletedAt }: FolderDeletion): SqlStatement[] {
  const folders = children.map((child) => ({ id: child.id, revision: child.localRevision - 1 }))
  const notes = moves.map(({ note }) => ({
    id: note.id,
    revision: note.localRevision - 1,
    updated: note.updatedAt,
    remote: note.remoteRevision,
    base: note.baseRemoteRevision,
    locked: Number(note.isLocked),
    op: note.lastOpId,
  }))

  // Validate both cardinality and identity. A concurrent addition, removal,
  // reparent, local write or acknowledgement must invalidate this whole batch.
  const guard = requireSnapshot(`
    exists (select 1 from folders where id = $1 and local_revision = $2
            and parent_folder_id is $3 and deleted_at is null)
    and (select count(*) from folders where parent_folder_id = $1 and deleted_at is null)
        = json_array_length($4)
    and (select count(distinct f.id) from json_each($4) as child
         cross join folders f on f.id = json_extract(child.value, '$.id')
         where f.parent_folder_id = $1 and f.deleted_at is null
           and f.local_revision = json_extract(child.value, '$.revision')) = json_array_length($4)
    and (select count(*) from notes where parent_folder_id = $1 and deleted_at is null)
        = json_array_length($5)
    and (select count(distinct n.id) from json_each($5) as child
         cross join notes n on n.id = json_extract(child.value, '$.id')
         where n.parent_folder_id = $1 and n.deleted_at is null
           and n.local_revision = json_extract(child.value, '$.revision')
           and n.remote_revision is json_extract(child.value, '$.remote')
           and n.base_remote_revision is json_extract(child.value, '$.base')
           and n.is_locked = json_extract(child.value, '$.locked')) = json_array_length($5)`,
    [folder.id, folder.localRevision, folder.parentFolderId, JSON.stringify(folders), JSON.stringify(notes)],
  )
  // Only metadata changes. In particular, a move must not rewrite a locked
  // payload, its search shadow, or a potentially large chat document.
  return [
    guard,
    {
      query: `update folders set parent_folder_id = $1, updated_at = $2,
                local_revision = local_revision + 1, sync_status = 'dirty'
              where parent_folder_id = $3 and deleted_at is null`,
      bindValues: [folder.parentFolderId, deletedAt, folder.id],
    },
    {
      query: `update notes set parent_folder_id = $1,
                updated_at = json_extract(child.value, '$.updated'),
                last_op_id = json_extract(child.value, '$.op'),
                local_revision = local_revision + 1, sync_status = 'dirty'
              from json_each($2) as child where notes.id = json_extract(child.value, '$.id')`,
      bindValues: [folder.parentFolderId, JSON.stringify(notes)],
    },
    {
      query: `update folders set deleted_at = $1, updated_at = $1,
                local_revision = local_revision + 1, sync_status = 'dirty' where id = $2`,
      bindValues: [deletedAt, folder.id],
    },
  ]
}
