CREATE MATERIALIZED VIEW `kept_partitions`
PARTITION BY `day`
REFRESH ASYNC EVERY(INTERVAL 10 MINUTE)
PROPERTIES ("partition_ttl_number" = "30", "colour" = "blue")
AS SELECT `day`, `id` FROM `sales`.`orders`;
