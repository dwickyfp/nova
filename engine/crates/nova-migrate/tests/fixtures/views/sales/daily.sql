CREATE MATERIALIZED VIEW `daily` (`day`, `total` COMMENT "sum of amount")
COMMENT "daily revenue"
PARTITION BY (`day`)
DISTRIBUTED BY HASH(`day`) BUCKETS 4
REFRESH ASYNC START("2026-01-01 00:00:00") EVERY(INTERVAL 1 HOUR)
ORDER BY (`day`)
PROPERTIES (
"replication_num" = "3",
"storage_medium" = "HDD",
"session.query_timeout" = "3600"
)
AS SELECT `sales`.`orders`.`day`, sum(`sales`.`orders`.`amount`) AS `total`
FROM `sales`.`orders`
GROUP BY `sales`.`orders`.`day`;
