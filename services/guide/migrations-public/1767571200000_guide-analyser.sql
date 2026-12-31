-- Up Migration
-- Phase 10, work package 3 (doc phase-10/03): the term analyser each source was indexed with. A change of analyser
-- (src/text/normalise.ts, ANALYSER) makes the next reindex rebuild the terms even when the content is unchanged.
ALTER TABLE guide.source ADD COLUMN analyser text NOT NULL DEFAULT 'v1' CHECK (analyser ~ '^v[0-9]{1,3}$');
COMMENT ON COLUMN guide.source.analyser IS 'The term analyser version the chunks were indexed with (normalise.ts ANALYSER).';

-- Down Migration
ALTER TABLE guide.source DROP COLUMN analyser;
