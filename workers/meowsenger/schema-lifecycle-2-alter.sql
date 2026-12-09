-- Step 3 of schema-lifecycle-2.sql: run ON ITS OWN. A "duplicate column name" error on a re-run is harmless.
-- (schema.sql already declares the column for fresh databases.)
ALTER TABLE lifecycle_jobs ADD COLUMN parked_at INTEGER;
