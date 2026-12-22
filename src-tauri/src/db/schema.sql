-- who-dis local store.
--
-- Gmail is the source of truth for mail itself (§6). This database holds only
-- what the gatekeeper needs to make and explain decisions, plus enough message
-- metadata to render lists without a round trip.

CREATE TABLE IF NOT EXISTS accounts (
    id                INTEGER PRIMARY KEY,
    email             TEXT    NOT NULL UNIQUE,
    canonical_email   TEXT    NOT NULL,
    -- How Google describes the account holder: their name and the URL of their
    -- profile picture. Cosmetic, and NULL for any account connected before the
    -- profile scope was asked for, so nothing may depend on either being set.
    display_name      TEXT,
    picture_url       TEXT,
    -- Who hosts the mail: 'gmail' or 'icloud'.
    provider          TEXT    NOT NULL DEFAULT 'gmail',
    -- Cursor for incremental sync (§7). NULL until the first full import ends.
    history_id        TEXT,
    initial_sync_done INTEGER NOT NULL DEFAULT 0,
    -- Per-account, not global (§21): a work mailbox and a personal one want
    -- different strictness, and one switch governing both would make the
    -- setting mean something different depending on which account is open.
    gatekeeper_mode   TEXT    NOT NULL DEFAULT 'balanced'
                      CHECK (gatekeeper_mode IN ('strict', 'balanced', 'off')),
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);

-- Send-as addresses and aliases, so mail the user sent to themselves and mail
-- addressed to an alias is recognised as their own (§11).
CREATE TABLE IF NOT EXISTS account_aliases (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email      TEXT    NOT NULL,
    canonical  TEXT    NOT NULL,
    UNIQUE (account_id, canonical)
);

-- Folders the user has made to file allowed senders into (§4's "allow, but not
-- into my inbox"). Each one is a real Gmail label, so filing works on the phone
-- and in the web client too; `gmail_label_id` is the id that label was given.
--
-- Declared before `senders` because that table's foreign key points at it, and
-- SQLite resolves a foreign key's target when the referencing row is written.
CREATE TABLE IF NOT EXISTS folders (
    id             INTEGER PRIMARY KEY,
    account_id     INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name           TEXT    NOT NULL,
    gmail_label_id TEXT    NOT NULL,
    -- Removed from this app's sidebar, but still a label in Gmail. Kept as a
    -- row rather than deleted because every sync re-reads the mailbox's labels,
    -- and a deleted row would simply come back on the next one.
    hidden         INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE (account_id, name)
);

-- One row per address the user has ever encountered.
--
-- `status` records only *explicit* user decisions. Trust inferred from having
-- written to someone lives in sent_recipients, and trust inferred from past
-- receipts is derived from messages. Keeping the three apart is what lets the
-- UI say precisely why a sender is trusted, and lets an inferred trust be
-- re-evaluated without erasing a deliberate choice.
CREATE TABLE IF NOT EXISTS senders (
    id           INTEGER PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email        TEXT    NOT NULL,
    canonical    TEXT    NOT NULL,
    display_name TEXT,
    domain       TEXT    NOT NULL,
    status       TEXT    NOT NULL DEFAULT 'unknown'
                 CHECK (status IN ('trusted', 'unknown', 'blocked')),
    -- Where a trusted sender's mail should land. NULL means the inbox, which is
    -- what "Allow to Inbox" leaves behind. Only meaningful while status is
    -- 'trusted': a blocked or undecided sender has nowhere to be routed to.
    folder_id    INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    -- Whether routed mail arrives already read. Paired with folder_id because
    -- the point of filing something away is usually not to be told about it.
    mark_read    INTEGER NOT NULL DEFAULT 0,
    -- Whether a blocked sender's mail goes straight to Trash rather than being
    -- held. Only meaningful while status is 'blocked'. "Delete" here means
    -- Gmail's Trash, which keeps it for 30 days — §5 reserves permanent
    -- deletion for the one action the user confirms by hand.
    auto_delete  INTEGER NOT NULL DEFAULT 0,
    first_seen   INTEGER,
    last_seen    INTEGER,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE (account_id, canonical)
);

CREATE INDEX IF NOT EXISTS idx_senders_domain ON senders (account_id, domain);
CREATE INDEX IF NOT EXISTS idx_senders_status ON senders (account_id, status);

CREATE TABLE IF NOT EXISTS domain_rules (
    id          INTEGER PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    domain      TEXT    NOT NULL,
    status      TEXT    NOT NULL CHECK (status IN ('trusted', 'blocked')),
    -- As on senders: send a blocked domain's mail straight to Trash.
    auto_delete INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    UNIQUE (account_id, domain)
);

-- Mailing lists are keyed on List-Id rather than the From address, because the
-- visible sender of a list message is often a per-message bounce address (§11).
CREATE TABLE IF NOT EXISTS list_rules (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    list_id    TEXT    NOT NULL,
    status     TEXT    NOT NULL CHECK (status IN ('trusted', 'blocked')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (account_id, list_id)
);

-- Every address the user has sent to. This is the strongest trust signal we
-- have (§4 rule 1) and is built by scanning the Sent mailbox.
CREATE TABLE IF NOT EXISTS sent_recipients (
    id           INTEGER PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    canonical    TEXT    NOT NULL,
    last_sent_at INTEGER NOT NULL,
    UNIQUE (account_id, canonical)
);

CREATE TABLE IF NOT EXISTS threads (
    id              INTEGER PRIMARY KEY,
    account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    gmail_thread_id TEXT    NOT NULL,
    subject         TEXT,
    last_message_at INTEGER,
    -- Set once any message in the thread has been let through, so a running
    -- conversation never splits across the inbox and the queue (§11).
    accepted        INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    UNIQUE (account_id, gmail_thread_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id                INTEGER PRIMARY KEY,
    account_id        INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    gmail_message_id  TEXT    NOT NULL,
    gmail_thread_id   TEXT    NOT NULL,
    sender_id         INTEGER REFERENCES senders(id) ON DELETE SET NULL,
    subject           TEXT,
    snippet           TEXT,
    received_at       INTEGER NOT NULL,
    label_ids         TEXT    NOT NULL DEFAULT '[]',
    list_id           TEXT,
    is_unread         INTEGER NOT NULL DEFAULT 0,
    is_starred        INTEGER NOT NULL DEFAULT 0,
    placement         TEXT    NOT NULL DEFAULT 'inbox'
                      CHECK (placement IN ('inbox', 'gatekeeper', 'blocked')),
    -- Set when a sender rule filed this message into a folder instead of the
    -- inbox. Deliberately not a fourth `placement`: routed mail *was* let
    -- through, so every rule about letting mail through — undo, blocking,
    -- thread continuity — should keep treating it as delivered. This only says
    -- which screen shows it.
    folder_id         INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    -- Where this message sat before the user's most recent decision moved it.
    -- Undo needs it: blocking a sender sweeps mail out of the inbox and out of
    -- the queue at once, and putting it all back in one place would be wrong.
    -- NULL means the message has never been moved by a decision.
    previous_placement TEXT
                      CHECK (previous_placement IN ('inbox', 'gatekeeper', 'blocked')),
    -- Serialised Reason, so the UI can explain the placement offline.
    reason            TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    UNIQUE (account_id, gmail_message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_placement
    ON messages (account_id, placement, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender
    ON messages (account_id, sender_id, received_at);
CREATE INDEX IF NOT EXISTS idx_messages_thread
    ON messages (account_id, gmail_thread_id);
-- The index on `folder_id` is created by `migrate` rather than here: this file
-- runs first and in full, and on an existing database `CREATE TABLE IF NOT
-- EXISTS messages` is a no-op, so the column doesn't exist yet.

-- Audit trail of what the user decided in the queue, kept so a decision can be
-- explained or undone later.
CREATE TABLE IF NOT EXISTS gatekeeper_decisions (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    sender_id  INTEGER REFERENCES senders(id) ON DELETE SET NULL,
    decision   TEXT    NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
