-- Baseline of the real migration history (step c2, note N81). There are no product tables yet: the data
-- foundation adds 0001 and later, each with its own explicit grants. The database-level and schema-level
-- access of the three roles is set by `ops bootstrap`, not here, because only an admin may change who can
-- use the public schema. This migration exists so that the migrate command, the template database and the
-- drift check run the real path from the first day. It changes nothing.
SELECT 1;
