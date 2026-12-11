# Sales Agent demo

This fixture describes a realistic, deterministic Indonesian omnichannel sales
warehouse for LakeSpace Agent Studio. It is synthetic: names are generated from a
fixed vocabulary, email addresses use the reserved `.test` domain, and no real
customer data or credentials are included.

## What is here

- Semantic model: `lakespace_sales_360.ossie.yaml` (Ossie 0.1.1) over the `LAKESPACE_SALES`
  schema, with fact tables `fact_sales`, `fact_returns` and
  `fact_sales_targets`, dimensions for locations, stores, sales representatives,
  customers, products and campaigns, and customer 360 and monthly
  sales-representative performance views

The data the model describes covers 2023-01-01 through 2026-09-21 and
deliberately includes channel shift toward mobile, regional mix, seasonal
promotions, customer tiers, cancellations, returns, margins, and monthly sales
targets.

## Loading data

The demo data loader for the LakeSpace engine is not there yet. The previous
loader targeted StarRocks and was removed with it.

## Good exploration prompts

- Compare recognized revenue, gross margin, and order count by channel for 2025.
- Which regions lost revenue versus the previous month, and was the change driven
  by fewer orders or lower average order value?
- Show the top 10 sales representatives by quota attainment in the latest
  completed month, including actual revenue and target.
- Which customer tiers have the highest return rate and lowest gross margin?
- Break down revenue by product category and campaign during Ramadan periods.
- Find high-revenue customers whose last purchase was more than 90 days ago.
- Which stores have high sales but unusually high return rates?
- Chart monthly mobile-app revenue and compare it with physical-store revenue.
