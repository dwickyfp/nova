-- Engine object catalog change counter: one row whose `n` grows by one in
-- the transaction of every change to engine_objects (create, update, drop,
-- undrop). A cache of the catalog (the policy store's name to object
-- resolver) reads `n` and refreshes when it moves.
--
-- A row, not a sequence: an UPDATE becomes visible only when the change
-- commits, so a reader that sees the new `n` also sees the new rows. A
-- sequence's nextval would be visible before the commit. Concurrent changes
-- serialize on this row; the store retries on a serialization failure.
--
-- The application login reads and bumps it; it never adds or removes rows.
CREATE TABLE nova_engine.engine_object_clock (
    one  boolean PRIMARY KEY DEFAULT true CHECK (one),
    n    bigint  NOT NULL CHECK (n >= 0)
);
INSERT INTO nova_engine.engine_object_clock (n) VALUES (0);
REVOKE ALL ON nova_engine.engine_object_clock FROM nova_engine_app;
GRANT SELECT, UPDATE ON nova_engine.engine_object_clock TO nova_engine_app;
