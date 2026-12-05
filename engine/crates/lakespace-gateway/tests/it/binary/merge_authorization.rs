use super::{Channel, FlightSqlServiceClient, query};

pub(super) async fn masked_source_key_updates_its_visible_match(
    actor: &mut FlightSqlServiceClient<Channel>,
    observer: &mut FlightSqlServiceClient<Channel>,
    src: &str,
    dst: &str,
) {
    actor
        .execute_update("use role masked_merger".into(), None)
        .await
        .unwrap();
    let source = format!("select id, qty from {src} where qty = 4");
    assert_eq!(query(observer, &source).await.unwrap(), ["4|4"]);
    assert_eq!(query(actor, &source).await.unwrap(), ["9|4"]);

    let targets = format!("select id, qty from {dst} where id in (4, 9) order by id");
    assert_eq!(
        query(observer, &targets).await.unwrap(),
        ["4|1004", "9|1009"]
    );
    let sql = format!(
        "merge into {dst} d using ({source}) s on d.id = s.id when matched then update set qty = s.qty"
    );
    assert_eq!(actor.execute_update(sql, None).await.unwrap(), 1);
    assert_eq!(query(observer, &targets).await.unwrap(), ["4|1004", "9|4"]);
}
