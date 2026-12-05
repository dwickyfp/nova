CREATE VIEW `customer_names` AS SELECT ifnull(`name`, 'n/a') AS `name`, if(`vip`, "yes", 'it''s a\\b') AS `Label`, substr(`name`, 1, 3) AS `initials` FROM `sales`.`customers`
