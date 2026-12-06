-- Dashboard images may be SVG drawings and up to 5 MB (LakeSpace D12).
--
-- Only the two 0064 checks widen: media_type adds image/svg+xml, and
-- size_bytes rises from 2 MB to 5 MB (5242880 bytes). An SVG row always holds
-- the drawing as the service rebuilt it from its allowlist, never the bytes as
-- sent, and is served as image/svg+xml with nosniff and a sandboxing CSP.
-- Grants, policies, the audit trigger and the immutability of rows are
-- unchanged. Existing rows satisfy the wider checks, so they validate at once.
ALTER TABLE nova_meta.viz_assets
    DROP CONSTRAINT viz_assets_media_type_check,
    DROP CONSTRAINT viz_assets_size_bytes_check,
    ADD CONSTRAINT viz_assets_media_type_check
        CHECK (media_type IN ('image/png','image/jpeg','image/webp','image/svg+xml')),
    ADD CONSTRAINT viz_assets_size_bytes_check
        CHECK (size_bytes BETWEEN 1 AND 5242880);
