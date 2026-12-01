use super::{Arc, ErrorCode, Store, code, ok, run};

#[test]
fn empty_source_still_requires_update() {
    let store = Arc::new(Store::default());
    let source = "select cast(1 as bigint) as id, 'x' as name, cast(2 as int) as qty where false";
    assert!(ok(&store, "overwriter", source).is_empty());
    let sql = format!(
        "merge into t d using ({source}) s on d.id = s.id
         when matched then update set qty = s.qty
         when not matched then insert (id, name, qty) values (s.id, s.name, s.qty)"
    );
    // Overwriter can read the entire target and insert into it.
    assert_eq!(
        code(run(&store, "overwriter", &sql)),
        ErrorCode::PermissionDenied
    );
    assert!(store.merges.lock().unwrap().is_empty());
}

#[test]
fn mask_only_target_refuses_merge_with_and_without_update() {
    let store = Arc::new(Store::default());
    let sql = "merge into t d using (select cast(1 as bigint) as id, cast(2 as int) as qty) s
               on d.id = s.id when matched then update set qty = s.qty";
    for role in ["masked_reader", "masked_updater"] {
        assert_eq!(
            code(run(&store, role, sql)),
            ErrorCode::PermissionDenied,
            "{role}"
        );
    }
    assert!(store.merges.lock().unwrap().is_empty());
}
