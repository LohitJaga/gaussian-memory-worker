-- Reinforce-on-use (2026-11-24): usage columns for memory_mark_used.
-- The worker also adds these at runtime (ensureUsageColumns in src/usage.ts), so running this is
-- optional; it lets the columns exist before the first mark. Not idempotent: SQLite has no
-- ADD COLUMN IF NOT EXISTS, so a second run fails with "duplicate column name" and changes nothing.
-- Apply: npx wrangler d1 execute gaussian-memory --remote --file sql/manual/0001_usage_columns.sql
-- Kept out of migrations/ (wrangler's default migrations_dir) on purpose: `wrangler d1 migrations apply`
-- would run it as a tracked migration and fail on columns ensureUsageColumns already added.
ALTER TABLE memories ADD COLUMN used_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN last_used INTEGER;
ALTER TABLE memories ADD COLUMN usage_known_since INTEGER;
