CREATE VIEW `big_order_count` SECURITY INVOKER AS WITH `recent` AS (SELECT `id` FROM `big_orders` WHERE `id` > 10) SELECT count(*) AS `n` FROM `recent`
