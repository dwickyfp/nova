| cell | datafusion | arrow-array | cargo check | errors (first) |
|---|---|---|---|---|
| m01-b54-df54-ice011-dfi011 | datafusion v54.2.0  | arrow-array v58.4.2  | exit=0 |  |
| m02-b55-df55-ice011-dfi011 | datafusion v54.2.0 datafusion v55.3.0  | arrow-array v58.4.2 arrow-array v59.3.3  | exit=101 | src/main.rs:8:5: error[E0308]: mismatched types: expected `datafusion::arrow::datatypes::Schema`, found `arrow_schema::schema::Schema` |
| m03-b55-df55-ice011-core | datafusion v55.3.0  | arrow-array v58.4.2 arrow-array v59.3.3  | exit=101 | src/main.rs:8:5: error[E0308]: mismatched types: expected `datafusion::arrow::datatypes::Schema`, found `arrow_schema::schema::Schema` |
| m04-b56-df56-ice011-dfi011 | datafusion v54.2.0 datafusion v56.0.0  | arrow-array v58.4.2 arrow-array v60.2.0  | exit=101 | src/main.rs:8:5: error[E0308]: mismatched types: expected `datafusion::arrow::datatypes::Schema`, found `arrow_schema::schema::Schema` |
| m05-b56-df56-ice011-core | datafusion v56.0.0  | arrow-array v58.4.2 arrow-array v60.2.0  | exit=101 | src/main.rs:8:5: error[E0308]: mismatched types: expected `datafusion::arrow::datatypes::Schema`, found `arrow_schema::schema::Schema` |
| m06-b55-df55-icegit-core | datafusion v55.3.0  | arrow-array v59.3.3 arrow-array v60.2.0  | exit=101 | src/main.rs:8:5: error[E0308]: mismatched types: expected `datafusion::arrow::datatypes::Schema`, found `arrow_schema::schema::Schema` |
| m07-b56-df56-icegit-core | datafusion v56.0.0  | arrow-array v60.2.0  | exit=0 |  |
| m08-b56-df56-icegit-dfigit | datafusion v56.0.0  | arrow-array v60.2.0  | exit=0 |  |
| m09-b56-df56-icehead-core | datafusion v56.0.0  | arrow-array v60.2.0  | exit=0 |  |
