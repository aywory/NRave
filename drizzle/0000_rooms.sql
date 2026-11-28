CREATE TABLE rooms (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL,
  update_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX rooms_expiration ON rooms (expires_at);
