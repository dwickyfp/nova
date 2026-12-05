CREATE MATERIALIZED VIEW `weekly` (`week`, `total`)
DISTRIBUTED BY RANDOM
REFRESH DEFERRED ASYNC EVERY(INTERVAL 2 WEEK)
PROPERTIES ("replication_num" = "1")
AS SELECT `day` AS `week`, sum(`total`) AS `total` FROM `sales`.`daily` GROUP BY `day`;
