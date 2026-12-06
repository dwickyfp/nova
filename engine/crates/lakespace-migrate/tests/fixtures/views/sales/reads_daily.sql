CREATE VIEW `reads_daily` AS SELECT `day`, `total` FROM `sales`.`daily` WHERE `total` > 0
