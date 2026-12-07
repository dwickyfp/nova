# City RBAC acceptance fixture

This fixture tests one shared LakeStudio agent with two users who have the same
role and different row scopes. It uses only synthetic data.

| Object | Name | Purpose |
| --- | --- | --- |
| StarRocks database and table | `rbac_city_demo.city_sales` | Four rows with `city` and `amount` |
| Role | `rbac_city_reader` | SELECT on the table |
| Users | `rbac_jakarta`, `rbac_bandung` | Each has only the reader role |
| Ranger scopes | `city = 'Jakarta'`, `city = 'Bandung'` | Applied per user under the role |
| Semantic model | `rbac_city_sales` | Maps the table and `total_amount` metric |
| Shared agent | `City RBAC Agent` | Bound to the semantic model and granted to the role |

## Status

The seed, the Python verifier and the browser verifier for this fixture ran on
the StarRocks and Ranger stack and were removed with it. There is no LakeSpace
engine replacement yet. The semantic model `city_sales.ossie.yaml` stays because
the backend unit tests read it.
