-- Migration 0002: per-trigger debounce for the Warden.
-- Adds warden_json TEXT column to store per-trigger last-wake timestamps
-- as a JSON object: { "anomaly": <ms>, "ticket": <ms>, "mention": <ms> }
-- Uses a separate column rather than altering warden_at to remain backwards-compatible.

ALTER TABLE rooms ADD COLUMN warden_json TEXT NOT NULL DEFAULT '{}';
