-- How often a statement evaluated each user function (DESCRIBE QUERY's
-- function_calls): a JSON object mapping each qualified name
-- (database.function) to the rows that function was evaluated for. User
-- functions are SQL UDFs and registered AI functions; built-in functions
-- are not counted. Written when the record is closed: {} for a query that
-- ran no user function, the count it reached for a cancelled or failed
-- one, NULL for a statement without a query plan or closed by another
-- instance. Purged with its record. Names and counts only: never an
-- argument or a result.
ALTER TABLE nova_engine.gateway_queries
    ADD COLUMN function_calls jsonb
        CHECK (function_calls IS NULL OR jsonb_typeof(function_calls) = 'object');
