-- HAND-WRITTEN (runnable spike, step c). drizzle-kit does not create extensions (feature request #2124), so
-- this migration enables citext. It must come BEFORE the migration that creates a citext column: the order
-- of the journal is the order of execution, and generate cannot see the dependency.
CREATE EXTENSION IF NOT EXISTS citext;
