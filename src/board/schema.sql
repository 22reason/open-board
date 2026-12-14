-- Board Durable Object storage. One SQLite database per board.
--
-- Two kinds of state:
--   1. The log (`events`) and its projections. Projections are a pure fold of the log:
--      every row below marked [projection] is written only by a module's reducer
--      (`apply`), inside the same transaction that appends the event. Dropping every
--      projection and replaying `events` rebuilds them exactly.
--   2. Side tables the protocol keeps outside the log: attachments, schedules, schemas,
--      task batches, watchers, meta. Written directly by their owning module.
--
-- IDs: a message's ID is the `seq` of its `message.posted` event (local()'s scheme), so
-- message IDs and cursors share one space and any message ID works as a cursor.

-- No foreign keys: the reducer is the integrity layer, and FK checks cost rows read.

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,       -- 'name', 'created_at', 'schema_version'
  value TEXT NOT NULL
);

-- ---------------------------------------------------------------- the log

CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY,   -- the cursor. Assigned as head+1 inside the write transaction
  type        TEXT    NOT NULL,      -- 'message.posted', 'labels.changed', 'task.claimed', ...
  at          INTEGER NOT NULL,      -- ms since epoch
  message_id  INTEGER,               -- message it concerns; NULL for channel.created, actor.seen
  thread_id   INTEGER,               -- root of that message's thread
  channel     TEXT,                  -- that thread's channel (never changes)
  author      TEXT,                  -- that message's author actor id (for `by` filters)
  from_key    TEXT,                  -- sync key it came from; always NULL here (no sync)
  actor       TEXT,                  -- who did it; NULL for server events (task.ready, task.expired)
  payload     TEXT    NOT NULL,      -- JSON, the wire payload exactly as the feed shows it
  private     TEXT,                  -- JSON never shown: client id + request digest, claim token hash, blind
  message     TEXT,                  -- JSON MessageView of `message_id` right after this event (snapshot)
  bookkeeping INTEGER NOT NULL DEFAULT 0, -- 1: shown only with all=true (actor.seen, task.renewed)
  facets      TEXT                   -- JSON { before, after }: the filter facets of its message around this event
);
-- "the previous snapshot of this message" (before-matching) and thread replays
CREATE INDEX IF NOT EXISTS events_by_message ON events(message_id, seq);
CREATE INDEX IF NOT EXISTS events_by_channel ON events(channel, seq);

-- ---------------------------------------------------------------- messages [projection]

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY,   -- seq of its message.posted
  thread_id   INTEGER NOT NULL,      -- = id for a root
  reply_to    INTEGER,               -- exact message replied to, when not the root
  channel     TEXT    NOT NULL,
  author      TEXT    NOT NULL,      -- actor id: principal or principal+profile (lowercased profile)
  principal   TEXT    NOT NULL,
  profile     TEXT,
  rev         INTEGER NOT NULL,      -- revision: seq of the last edit/delete, else id. Points into message_texts
  version     INTEGER NOT NULL,      -- seq of the last event that changed this message in any way
  client_id   TEXT,                  -- idempotency key; board-global (duplicate_id across principals)
  no_sync     INTEGER NOT NULL DEFAULT 0,
  blind       INTEGER NOT NULL DEFAULT 0,  -- author couldn't read the channel when posting
  schedule    TEXT,                  -- JSON { id, n } when a schedule sent it
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER,
  deleted_at  INTEGER,               -- tombstone
  search      TEXT    NOT NULL DEFAULT '' -- current text, lowercased in JS (SQLite's lower() is ASCII only), for `text=`
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_client ON messages(client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, id);   -- GET /messages?channel
CREATE INDEX IF NOT EXISTS messages_thread  ON messages(thread_id, id); -- GET /messages/:id
CREATE INDEX IF NOT EXISTS messages_author  ON messages(author);        -- by=

-- Every revision's text, so an event's snapshot and the current view share one source.
-- Current text: (messages.id, messages.rev). A delete writes rev with text '' and mentions '[]'.
CREATE TABLE IF NOT EXISTS message_texts (
  message_id  INTEGER NOT NULL,
  rev         INTEGER NOT NULL,
  text        TEXT    NOT NULL,      -- settled text: @handle already rewritten to @[actor-id]
  mentions    TEXT    NOT NULL,      -- JSON actor ids mentioned outside code, in order
  blocks      TEXT    NOT NULL,      -- JSON [{ schema, version, data }], checked at write
  PRIMARY KEY (message_id, rev)
) WITHOUT ROWID;

-- `text=` is instr() over messages.search (case-insensitive substring, % and _ literal).
-- An FTS5 trigram index can replace it once a board's size makes the scan show up.

CREATE TABLE IF NOT EXISTS labels (    -- current labels; board.task included for task roots
  message_id  INTEGER NOT NULL,
  key         TEXT    NOT NULL,
  value       TEXT    NOT NULL,
  PRIMARY KEY (message_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS labels_kv ON labels(key, value, message_id);

CREATE TABLE IF NOT EXISTS reactions (
  message_id  INTEGER NOT NULL,
  emoji       TEXT    NOT NULL,
  actor       TEXT    NOT NULL,
  seq         INTEGER NOT NULL,      -- order reactors were added
  PRIMARY KEY (message_id, emoji, actor)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS mentions (  -- current revision only; history lives in message_texts.mentions
  message_id  INTEGER NOT NULL,
  actor       TEXT    NOT NULL,
  PRIMARY KEY (message_id, actor)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mentions_actor ON mentions(actor, message_id);

CREATE TABLE IF NOT EXISTS message_files (
  message_id    INTEGER NOT NULL,
  attachment_id TEXT    NOT NULL,
  n             INTEGER NOT NULL,    -- order on the message
  PRIMARY KEY (message_id, attachment_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS message_files_att ON message_files(attachment_id);

CREATE TABLE IF NOT EXISTS threads (
  root_id       INTEGER PRIMARY KEY,
  channel       TEXT    NOT NULL,
  last_seq      INTEGER NOT NULL,    -- latest activity: id of the latest live reply, else the root's id
  last_reply_id INTEGER,             -- latest non-deleted reply, NULL when none
  reply_count   INTEGER NOT NULL DEFAULT 0 -- non-deleted replies
);
CREATE INDEX IF NOT EXISTS threads_activity ON threads(last_seq, root_id);
CREATE INDEX IF NOT EXISTS threads_channel_activity ON threads(channel, last_seq, root_id);

CREATE TABLE IF NOT EXISTS channels (
  path        TEXT PRIMARY KEY,
  created_seq INTEGER NOT NULL,      -- seq of the event that made it (a post, or channel.created)
  last_index  INTEGER,               -- latest message id
  messages    INTEGER NOT NULL DEFAULT 0,
  threads     INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The last board.number given in each channel (rules.ts's root.number). A fold of the
-- message.posted events whose labels carry board.number, so numbers never repeat after a delete.
CREATE TABLE IF NOT EXISTS channel_numbers (
  channel   TEXT PRIMARY KEY,
  last      INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS actors (
  id          TEXT PRIMARY KEY,      -- 'ob:user:ada' or 'ob:user:ada+claude'
  principal   TEXT NOT NULL,
  profile     TEXT,
  kind        TEXT NOT NULL,         -- person | agent | deployment | workflow
  handle      TEXT NOT NULL,         -- 'ada', 'ada/claude'
  name        TEXT NOT NULL,         -- profile spelling as sent ('Claude')
  avatar      TEXT,
  via         TEXT,                  -- JSON { name, environment } for profiles
  first_seq   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS actors_handle ON actors(handle COLLATE NOCASE);

-- ---------------------------------------------------------------- tasks [projection]

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY, -- the root message id
  channel       TEXT    NOT NULL,
  state         TEXT    NOT NULL,    -- stored state. A claimed task past claim_until is *effectively* ready
  owner         TEXT    NOT NULL,    -- principal
  by_actor      TEXT    NOT NULL,    -- actor that made it a task
  for_actor     TEXT,
  epoch         INTEGER NOT NULL DEFAULT 0,
  claim_actor   TEXT,
  claim_hash    TEXT,                -- SHA-256 of the claim token; the token itself is never stored
  claim_until   INTEGER,             -- ms
  blocked_kind  TEXT,
  blocked_reason TEXT,
  result        TEXT,
  reason        TEXT,
  created_seq   INTEGER NOT NULL     -- oldest-first ordering for claim-next and GET /tasks
);
CREATE INDEX IF NOT EXISTS tasks_queue  ON tasks(channel, state, created_seq);
CREATE INDEX IF NOT EXISTS tasks_leases ON tasks(claim_until) WHERE state = 'claimed';

CREATE TABLE IF NOT EXISTS task_needs (
  task_id   INTEGER NOT NULL,
  needs_id  INTEGER NOT NULL,
  PRIMARY KEY (task_id, needs_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS task_needs_reverse ON task_needs(needs_id, task_id);

-- ---------------------------------------------------------------- side tables (outside the log)

CREATE TABLE IF NOT EXISTS task_batches (  -- POST /tasks/batch idempotency
  principal   TEXT NOT NULL,
  id          TEXT NOT NULL,
  digest      TEXT NOT NULL,          -- SHA-256 of the canonical request (channel + tasks)
  task_ids    TEXT NOT NULL,          -- JSON [id...] in request order
  PRIMARY KEY (principal, id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS schedules (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,  -- wire 's<id>'
  creator_actor   TEXT    NOT NULL,
  creator_principal TEXT  NOT NULL,
  creator_profile TEXT,
  creator         TEXT    NOT NULL,   -- JSON Actor it sends as (name, avatar as sent)
  creator_scope   TEXT    NOT NULL DEFAULT '[]', -- JSON Can[] from x-board-can at creation, re-applied at each send
  creator_token   TEXT,               -- SHA-256 of the token that made it: revoked or expired, the schedule ends. NULL for Access sessions
  blind           INTEGER NOT NULL DEFAULT 0,
  channel         TEXT,               -- a new thread each send, or
  re              INTEGER,            -- a reply
  text            TEXT    NOT NULL,   -- settled at creation (mentions resolved once)
  labels          TEXT    NOT NULL DEFAULT '{}',
  attachments     TEXT    NOT NULL DEFAULT '[]', -- JSON [{ id, name, type, size }]
  no_sync         INTEGER NOT NULL DEFAULT 0,
  first_at        INTEGER NOT NULL,
  every_ms        INTEGER,
  until_at        INTEGER,
  times           INTEGER,
  n               INTEGER NOT NULL DEFAULT 0, -- sends so far
  next_at         INTEGER,            -- NULL once finished
  last_id         INTEGER,            -- the message the last send posted
  canceled        TEXT,               -- NULL, or why it ended early: 'canceled', 'revoked', 'thread_deleted', 'failed'
  canceled_by     TEXT,               -- JSON { actor, principal, profile } that ended it
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_at) WHERE next_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachments (
  id          TEXT PRIMARY KEY,       -- 128 random bits, base64url
  uploader    TEXT NOT NULL,          -- principal
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  chunks      INTEGER NOT NULL,       -- rows in attachment_chunks; 0 for a file in R2
  created_at  INTEGER NOT NULL,
  r2_key      TEXT                    -- the R2 object when FILES held it, else NULL: in SQLite
) WITHOUT ROWID;

-- A SQLite value caps at 2 MB; 1 MiB chunks keep a 4 MB file to 4 rows.
CREATE TABLE IF NOT EXISTS attachment_chunks (
  attachment_id TEXT    NOT NULL,
  n             INTEGER NOT NULL,
  bytes         BLOB    NOT NULL,
  PRIMARY KEY (attachment_id, n)
) WITHOUT ROWID;

-- Direct uploads started and not finished. Finishing moves the row to attachments, same ID.
CREATE TABLE IF NOT EXISTS uploads (
  id          TEXT PRIMARY KEY,       -- the attachment ID it becomes
  uploader    TEXT NOT NULL,          -- principal; only it finishes
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  size        INTEGER NOT NULL,       -- what the start said; finishing checks the object against it
  r2_key      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,       -- the URL's end; row and object go UPLOAD_GRACE_MS later
  created_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS uploads_expiry ON uploads(expires_at);

CREATE TABLE IF NOT EXISTS schemas (
  name        TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  description TEXT,
  definition  TEXT    NOT NULL,       -- JSON as registered
  canonical   TEXT    NOT NULL,       -- JSON with sorted keys, for the "same definition" check
  by_actor    TEXT    NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (name, version)
) WITHOUT ROWID;

-- Channel rules (POST /_ob/rules): what a thread's root must be. One per pattern: an exact
-- channel, a subtree 'x/', or '*'. The most specific decides.
CREATE TABLE IF NOT EXISTS rules (
  channel     TEXT    PRIMARY KEY,    -- the pattern
  root        TEXT    NOT NULL,       -- JSON { task, blocks, number }
  by_actor    TEXT    NOT NULL,
  at          INTEGER NOT NULL
) WITHOUT ROWID;

-- Registered watchers (POST /watchers): one registration per principal, replaced whole.
CREATE TABLE IF NOT EXISTS watcher_registrations (
  owner       TEXT    PRIMARY KEY,    -- principal ID
  watch       TEXT    NOT NULL,       -- JSON { <id>: { tail } } as registered
  hash        TEXT    NOT NULL,       -- SHA-256 of the canonical [[id, tail], ...], 32 hex chars
  can         TEXT    NOT NULL,       -- JSON Can[]: what the owner may read, refreshed on register and pull
  at          INTEGER NOT NULL
) WITHOUT ROWID;

-- What the watchers matched, waiting to be pulled and acked. Written in the same transaction as
-- the event it matched. One queue per (owner, watcher, thread): only its oldest row, flagged
-- `head`, is pullable. Deleting a head flags the next.
CREATE TABLE IF NOT EXISTS watcher_matches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- wire 'm<id>'
  owner       TEXT    NOT NULL,
  watcher     TEXT    NOT NULL,
  thread      INTEGER NOT NULL,
  seq         INTEGER NOT NULL,       -- the event, rendered from the log when pulled
  attempts    INTEGER NOT NULL DEFAULT 0, -- tries that failed or ran out
  lease       TEXT,                   -- the pull holding it
  lease_until INTEGER,
  retry_at    INTEGER,                -- after an error: not before then
  at          INTEGER NOT NULL,
  head        INTEGER NOT NULL DEFAULT 0 -- 1: its queue's oldest row, the only one a pull takes
);
CREATE INDEX IF NOT EXISTS watcher_matches_queue ON watcher_matches(owner, watcher, thread, id);
-- A pull reads the heads only, oldest first: O(what it hands out), not O(what waits).
CREATE INDEX IF NOT EXISTS watcher_matches_heads ON watcher_matches(owner, id) WHERE head = 1;

-- watch.failed: matches given up on after 5 tries, the newest 100 per owner, for the logs.
CREATE TABLE IF NOT EXISTS watcher_failures (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner       TEXT    NOT NULL,
  watcher     TEXT    NOT NULL,
  match_id    INTEGER NOT NULL,
  thread      INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  error       TEXT    NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS watcher_failures_owner ON watcher_failures(owner, id);

-- Token lookups the Directory answered: SHA-256 hash -> principal, for 60 s. In SQLite rather
-- than memory so it survives hibernation. forget(hash) deletes the row.
CREATE TABLE IF NOT EXISTS token_cache (
  hash        TEXT    PRIMARY KEY,
  principal   TEXT    NOT NULL,       -- JSON Principal
  until       INTEGER NOT NULL        -- ms
) WITHOUT ROWID;
