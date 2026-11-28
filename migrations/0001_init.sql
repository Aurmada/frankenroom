-- Frankenroom D1 schema (SQLite)
-- Migration 0001: initial schema

CREATE TABLE IF NOT EXISTS rooms (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  sim         TEXT    NOT NULL DEFAULT '{}',   -- JSON: simulator state
  last_tick   INTEGER NOT NULL DEFAULT 0,       -- unix seconds of last tick
  warden_at   INTEGER NOT NULL DEFAULT 0        -- unix ms of last warden wake
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  room    TEXT    NOT NULL,
  ts      INTEGER NOT NULL,
  source  TEXT    NOT NULL,
  kind    TEXT    NOT NULL,
  actor   TEXT    NOT NULL DEFAULT '',
  body    TEXT    NOT NULL DEFAULT '',
  data    TEXT    NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_room_id ON events (room, id);

CREATE TABLE IF NOT EXISTS proposals (
  id          TEXT    PRIMARY KEY,
  room        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  by_source   TEXT    NOT NULL,
  by_actor    TEXT    NOT NULL DEFAULT '',
  action      TEXT    NOT NULL,
  target      TEXT,
  params      TEXT    NOT NULL DEFAULT '{}',   -- JSON
  rationale   TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'pending',  -- 'pending' | 'approved' | 'denied'
  decided_by  TEXT,
  decided_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_proposals_room ON proposals (room, created_at);
