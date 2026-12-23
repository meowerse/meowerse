-- D1 meowerse-ingest. No IP addresses or other request metadata are stored.
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT NOT NULL,
  install_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  app_version TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  body BLOB NOT NULL,
  UNIQUE (app, install_id, batch_id)
);
CREATE INDEX IF NOT EXISTS batches_install ON batches (app, install_id, received_at);
CREATE INDEX IF NOT EXISTS batches_age ON batches (received_at);
-- One row per UTC day so the global cap costs one read, even for rejected uploads.
CREATE TABLE IF NOT EXISTS usage (day INTEGER PRIMARY KEY, n INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS batches_usage AFTER INSERT ON batches BEGIN
  INSERT INTO usage (day, n, bytes) VALUES (NEW.received_at / 86400000, 1, NEW.bytes)
  ON CONFLICT (day) DO UPDATE SET n = n + 1, bytes = bytes + NEW.bytes;
END;
