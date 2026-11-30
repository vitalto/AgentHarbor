CREATE TABLE project (
  id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text,
  time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
  sandboxes text NOT NULL, commands text, icon_url_override text,
  time_active integer DEFAULT 0 NOT NULL, time_archived integer
);
CREATE TABLE session_v2 (
  id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text,
  fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL,
  path text, title text, version text NOT NULL, share_url text, summary_additions integer,
  summary_deletions integer, summary_files integer, summary_diffs text, metadata text,
  cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
  tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
  tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL,
  revert text, permission text, agent text, model text, time_created integer NOT NULL,
  time_updated integer NOT NULL, time_compacting integer, time_archived integer,
  time_suspended integer, resume_attempts integer DEFAULT 0 NOT NULL, time_idle integer,
  time_viewed integer, idle_outcome text, time_busy integer,
  FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
);
CREATE TABLE session_message (
  id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
);
CREATE TABLE session_part (
  message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL,
  call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  PRIMARY KEY (message_id, ordinal),
  FOREIGN KEY (message_id) REFERENCES session_message(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id);
CREATE INDEX session_message_time_created_idx ON session_message (time_created);
CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);
CREATE INDEX session_v2_project_idx ON session_v2 (project_id);
CREATE INDEX session_v2_workspace_idx ON session_v2 (workspace_id);
CREATE INDEX session_v2_parent_idx ON session_v2 (parent_id);
CREATE INDEX session_v2_time_suspended_idx ON session_v2 (time_suspended) WHERE time_suspended IS NOT NULL;

INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES
  ('proj_alpha', 'C:/Work/Alpha', 'git', 'Alpha', 100, 100, '[]'),
  ('proj_beta', 'C:/Work/Beta', 'git', 'Beta', 100, 100, '[]');
INSERT INTO session_v2 (
  id, project_id, workspace_id, parent_id, slug, directory, title, version, agent, model,
  cost, tokens_input, tokens_output, time_created, time_updated, time_busy, time_idle, idle_outcome
) VALUES
  ('ses_alpha', 'proj_alpha', 'ws_alpha', NULL, 'alpha', 'C:/Work/Alpha/worktree', 'Same title',
   '2.4.3', 'build', '{"providerID":"fixture","id":"demo","variant":"medium"}', 1.125, 17, 42,
   100, 100, 102, 101, 'succeeded'),
  ('ses_child', 'proj_alpha', 'ws_alpha', 'ses_alpha', 'child', 'C:/Work/Alpha/worktree', 'Child',
   '2.4.3', 'explore', NULL, 0, 0, 0, 100, 100, NULL, NULL, NULL),
  ('ses_beta', 'proj_beta', NULL, NULL, 'beta', 'C:/Work/Beta', 'Same title',
   '2.4.3', NULL, NULL, 0, 0, 0, 100, 100, NULL, NULL, NULL);
INSERT INTO session_message VALUES
  ('msg_z', 'ses_alpha', 'user', 2, 100, 100,
   '{"text":"Привет [Image 1]","files":[{"name":"pixel.png","data":"iVBO","mime":"image/png","source":{"type":"uri","uri":"file:///C:/Work/Alpha/pixel.png"}}]}'),
  ('msg_a', 'ses_alpha', 'assistant', 7, 100, 100,
   '{"content":[],"model":{"providerID":"fixture","id":"demo"},"tokens":{"input":17,"output":42},"finish":"stop"}'),
  ('msg_beta', 'ses_beta', 'assistant', 1, 100, 100, '{"content":[]}');
INSERT INTO session_part VALUES
  ('msg_a', 'ses_alpha', 3, 'tool', 'call_fixture', 100, 100,
   '{"tool":"question","state":{"status":"completed","metadata":{"answers":[["One"]]}}}'),
  ('msg_a', 'ses_alpha', 1, 'text', NULL, 100, 100, '{"text":""}'),
  ('msg_a', 'ses_alpha', 5, 'file', NULL, 100, 100,
   '{"mime":"text/plain","url":"file:///C:/Work/Alpha/result.txt","data":"YQ=="}'),
  ('msg_beta', 'ses_beta', 1, 'text', NULL, 100, 100, '{"text":""}');
