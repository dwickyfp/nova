CREATE MATERIALIZED VIEW `on_demand`
REFRESH MANUAL
AS SELECT `id`, `amount` FROM `sales`.`orders`;
