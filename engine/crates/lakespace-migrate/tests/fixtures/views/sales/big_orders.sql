CREATE VIEW `big_orders` (`id` COMMENT "order id", `amount`) COMMENT "orders over 100" AS SELECT `sales`.`orders`.`id` AS `id`, `sales`.`orders`.`amount` AS `amount`
FROM `default_catalog`.`sales`.`orders`
WHERE `sales`.`orders`.`amount` > 100;
