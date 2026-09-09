import { query, queryOne, run, withTransaction } from '../db.js';
import { ContextNotebook, type ContextNote } from '../../services/context-notebook.js';

/** Scope is supplied by the trusted conversation, never by tool arguments. */
export const openContextNotebook = (
  conversationId: string,
  projectId: string | null,
): ContextNotebook => {
  const assertOwner = () => {
    const conversation = queryOne<{ project_id: string | null }>(
      'SELECT project_id FROM conversations WHERE id = ?',
      [conversationId],
    );
    if (!conversation || conversation.project_id !== projectId)
      throw new Error('上下文笔记不属于当前对话或项目');
  };
  assertOwner();
  const liveIds = new Set(
    query<{ id: string }>('SELECT id FROM messages WHERE conversation_id = ?', [
      conversationId,
    ]).map((r) => r.id),
  );
  const notes = query<{
    id: string;
    content: string;
    source_ids: string;
    supersedes: string;
    active: number;
  }>('SELECT * FROM context_notes WHERE conversation_id = ? ORDER BY rowid', [conversationId])
    .map((n): ContextNote => ({
      id: n.id,
      content: n.content,
      sourceIds: JSON.parse(n.source_ids),
      supersedes: JSON.parse(n.supersedes),
      active: !!n.active,
    }))
    .filter((n) => n.sourceIds.every((id) => liveIds.has(id)));
  const covered = query<{ message_id: string }>(
    'SELECT message_id FROM context_note_coverage WHERE conversation_id = ?',
    [conversationId],
  ).map((r) => r.message_id);
  return new ContextNotebook({
    notes,
    covered,
    commit: (newNotes, ids) => {
      assertOwner();
      withTransaction(() => {
        const sourceIds = [...new Set([...ids, ...newNotes.flatMap((n) => n.sourceIds)])];
        for (const id of sourceIds) {
          if (
            !queryOne('SELECT id FROM messages WHERE id = ? AND conversation_id = ?', [
              id,
              conversationId,
            ])
          )
            throw new Error('笔记来源已删除或不属于当前对话');
        }
        for (const note of newNotes) {
          for (const id of note.supersedes) {
            if (
              !queryOne(
                'SELECT id FROM context_notes WHERE id = ? AND conversation_id = ? AND active = 1',
                [id, conversationId],
              )
            )
              throw new Error('被替代笔记不属于当前对话');
            run('UPDATE context_notes SET active = 0 WHERE id = ? AND conversation_id = ?', [
              id,
              conversationId,
            ]);
          }
          run(
            'INSERT INTO context_notes (id, conversation_id, content, source_ids, supersedes, active) VALUES (?, ?, ?, ?, ?, 1)',
            [
              note.id,
              conversationId,
              note.content,
              JSON.stringify(note.sourceIds),
              JSON.stringify(note.supersedes),
            ],
          );
        }
        for (const id of ids)
          run(
            'INSERT OR IGNORE INTO context_note_coverage (conversation_id, message_id) VALUES (?, ?)',
            [conversationId, id],
          );
      });
    },
  });
};
