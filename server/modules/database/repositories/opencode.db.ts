import { getConnection } from '@/modules/database/connection.js';

/** Used by Providers and the chat gateway to retain native source identity, deletion and input receipts across reconnects. */
export const openCodeDb = {
  source(database: string, id: string) {
    return getConnection().prepare('SELECT app_id, suppressed, native_archived, local_archived, index_revision FROM opencode_sources WHERE database_path = ? AND native_id = ?')
      .get(database, id) as { app_id: string; suppressed: number; native_archived: number; local_archived: number; index_revision: string | null } | undefined;
  },
  claimProfile(appId: string, database: string) {
    getConnection().prepare('INSERT OR IGNORE INTO opencode_app_profiles(app_id,database_path) VALUES(?,?)').run(appId, database);
    if (this.databaseFor(appId) !== database) throw Error('OpenCode session belongs to another database.');
  },
  databaseFor(appId: string) {
    return (getConnection().prepare(`SELECT database_path FROM opencode_app_profiles WHERE app_id=?
      UNION ALL SELECT database_path FROM opencode_sources WHERE app_id=? AND suppressed=0 LIMIT 1`).get(appId, appId) as { database_path: string } | undefined)?.database_path;
  },
  bind(database: string, nativeId: string, appId: string, archived = false, indexRevision: string | null = null) {
    getConnection().prepare(`INSERT INTO opencode_sources(database_path,native_id,app_id,native_archived,index_revision) VALUES(?,?,?,?,?)
      ON CONFLICT(database_path,native_id) DO UPDATE SET app_id=excluded.app_id, native_archived=excluded.native_archived,
        index_revision=COALESCE(excluded.index_revision,opencode_sources.index_revision)`)
      .run(database, nativeId, appId, Number(archived), indexRevision);
  },
  setLocalArchive(appId: string, archived: boolean) {
    getConnection().prepare('UPDATE opencode_sources SET local_archived=? WHERE app_id=? AND suppressed=0').run(Number(archived), appId);
  },
  suppressAndDelete(appId: string) {
    const db = getConnection();
    db.transaction(() => {
      db.prepare('UPDATE opencode_sources SET suppressed=1 WHERE app_id=?').run(appId);
      db.prepare('DELETE FROM sessions WHERE session_id=?').run(appId);
    })();
  },
  pendingSelection(appId: string) {
    return getConnection().prepare('SELECT generation,native_id,last_user,model,variant,agent FROM opencode_pending_selection WHERE app_id=?')
      .get(appId) as { generation: string; native_id: string | null; last_user: string | null; model: string; variant: string | null; agent: string | null } | undefined;
  },
  rememberSelection(appId: string, generation: string, nativeId: string | null, lastUser: string | null, selection: { model: string; effort: string | null; agent: string | null }) {
    getConnection().prepare(`INSERT INTO opencode_pending_selection(app_id,generation,native_id,last_user,model,variant,agent) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(app_id) DO UPDATE SET generation=excluded.generation,native_id=excluded.native_id,last_user=excluded.last_user,
        model=excluded.model,variant=excluded.variant,agent=excluded.agent`)
      .run(appId, generation, nativeId, lastUser, selection.model, selection.effort, selection.agent);
  },
  forgetSelection(appId: string, generation: string) {
    getConnection().prepare('DELETE FROM opencode_pending_selection WHERE app_id=? AND generation=?').run(appId, generation);
  },
  input(appId: string, id: string) {
    return getConnection().prepare('SELECT digest,coalesce(receipt_digest,digest) AS receipt_digest,generation,before_cursor,native_message_id FROM opencode_inputs WHERE app_id=? AND client_id=?')
      .get(appId, id) as { digest: string; receipt_digest: string; generation: string | null; before_cursor: number | null; native_message_id: string | null } | undefined;
  },
  admit(appId: string, id: string, digest: string) {
    return getConnection().prepare('INSERT OR IGNORE INTO opencode_inputs(app_id,client_id, digest) VALUES(?,?,?)').run(appId, id, digest).changes > 0;
  },
  startInput(appId: string, id: string, generation: string, beforeCursor: number, receiptDigest: string, attachmentMessage?: string) {
    getConnection().prepare('UPDATE opencode_inputs SET generation=?,before_cursor=?,receipt_digest=?,attachment_message=? WHERE app_id=? AND client_id=?')
      .run(generation, beforeCursor, receiptDigest, attachmentMessage ?? null, appId, id);
  },
  accept(appId: string, id: string, nativeId: string) {
    getConnection().prepare('UPDATE opencode_inputs SET native_message_id=? WHERE app_id=? AND client_id=?').run(nativeId, appId, id);
  },
  messageClients(appId: string) {
    const rows = getConnection().prepare('SELECT native_message_id, client_id, attachment_message FROM opencode_inputs WHERE app_id=? AND native_message_id IS NOT NULL')
      .all(appId) as { native_message_id: string; client_id: string; attachment_message: string | null }[];
    return new Map(rows.map(row => [row.native_message_id, row]));
  },
  accepted(appId: string) {
    return (getConnection().prepare('SELECT client_id FROM opencode_inputs WHERE app_id=? AND native_message_id IS NOT NULL').all(appId) as { client_id: string }[]).map(row => row.client_id);
  },
  forgetUnsent(appId: string, id: string) {
    getConnection().prepare('DELETE FROM opencode_inputs WHERE app_id=? AND client_id=? AND native_message_id IS NULL').run(appId, id);
  },
  // Persist the attempt before native Enter so an uncertain receipt never causes a second send after restart.
  claimRetry(appId: string, nativeId: string, generation: string, failedSeq: number, attempt: number, beforeCursor: number, digest: string) {
    return getConnection().prepare(`INSERT INTO opencode_retry (app_id,native_id,generation,failed_seq,attempt,before_cursor,digest)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(app_id) DO UPDATE SET native_id=excluded.native_id,generation=excluded.generation,
        failed_seq=excluded.failed_seq,attempt=excluded.attempt,before_cursor=excluded.before_cursor,digest=excluded.digest,retry_user_id=NULL
      WHERE opencode_retry.native_id<>excluded.native_id OR opencode_retry.generation<>excluded.generation
        OR opencode_retry.failed_seq<excluded.failed_seq`)
      .run(appId, nativeId, generation, failedSeq, attempt, beforeCursor, digest).changes > 0;
  },
  retry(appId: string) {
    return getConnection().prepare('SELECT native_id,generation,failed_seq,attempt,before_cursor,digest,retry_user_id FROM opencode_retry WHERE app_id=?')
      .get(appId) as { native_id: string; generation: string; failed_seq: number; attempt: number; before_cursor: number;
        digest: string; retry_user_id: string | null } | undefined;
  },
  acceptRetry(appId: string, generation: string, failedSeq: number, retryUserId: string) {
    getConnection().prepare('UPDATE opencode_retry SET retry_user_id=? WHERE app_id=? AND generation=? AND failed_seq=?')
      .run(retryUserId, appId, generation, failedSeq);
  },
};
