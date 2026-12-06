DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM nova_meta.viz_rebind_windows) THEN
        RAISE EXCEPTION 'Retain the Dataviz review windows and approval evidence';
    END IF;
END
$guard$;
DROP TABLE nova_meta.viz_archival_publications;
DROP TABLE nova_meta.viz_rebind_receipts;
DROP VIEW nova_meta.viz_rebind_inventory;
DROP VIEW nova_meta.viz_rebind_archival;
DROP VIEW nova_meta.viz_rebind_live_pins;
DROP TABLE nova_meta.viz_rebind_windows;
