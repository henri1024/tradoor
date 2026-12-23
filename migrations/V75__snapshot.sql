-- Chart pictures shared by link. The picture itself is a file in the data
-- folder (snapshots/{id}); this row says whose it is and what it shows.
CREATE TABLE snapshot (
    id         TEXT PRIMARY KEY,
    owner      TEXT NOT NULL,
    name       TEXT NOT NULL,
    market     TEXT,
    timeframe  TEXT,
    mime       TEXT NOT NULL,
    bytes      INTEGER NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX snapshot_owner ON snapshot (owner, created_at DESC);
CREATE INDEX snapshot_new ON snapshot (created_at DESC);
