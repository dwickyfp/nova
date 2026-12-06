-- Reverses 0077_viz_assets_svg.sql. Run only by the metadata migrator
-- (--revert 77), in maintenance, as the schema owner. The 0064 checks return.
-- Registry rows are never changed or removed (an older dashboard revision may
-- still show the picture), so SVG pictures and pictures over 2 MB registered
-- under 0077 are kept: the narrower checks then apply to new rows only
-- (NOT VALID) and are validated only when no such row exists.
ALTER TABLE nova_meta.viz_assets
    DROP CONSTRAINT viz_assets_media_type_check,
    DROP CONSTRAINT viz_assets_size_bytes_check,
    ADD CONSTRAINT viz_assets_media_type_check
        CHECK (media_type IN ('image/png','image/jpeg','image/webp')) NOT VALID,
    ADD CONSTRAINT viz_assets_size_bytes_check
        CHECK (size_bytes BETWEEN 1 AND 2097152) NOT VALID;
DO $body$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM nova_meta.viz_assets
                   WHERE media_type NOT IN ('image/png','image/jpeg','image/webp')) THEN
        ALTER TABLE nova_meta.viz_assets VALIDATE CONSTRAINT viz_assets_media_type_check;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM nova_meta.viz_assets WHERE size_bytes > 2097152) THEN
        ALTER TABLE nova_meta.viz_assets VALIDATE CONSTRAINT viz_assets_size_bytes_check;
    END IF;
END
$body$;
