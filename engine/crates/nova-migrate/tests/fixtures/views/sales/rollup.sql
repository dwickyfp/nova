CREATE MATERIALIZED VIEW `rollup` AS SELECT `day`, sum(`amount`) FROM `orders` GROUP BY `day`;
