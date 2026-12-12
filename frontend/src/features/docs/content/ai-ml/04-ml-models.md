---
title: ML Models
description: Train a model from a query, give a version an alias, and predict new values.
---

## What it is

A model learns from examples. **Classification** predicts a category, such as
whether a customer leaves. **Regression** predicts a number, such as spending.
An alias is a name that points to a particular model version for predictions.

## Before you start

Your active role must be able to read the training data. Prepare a query whose
rows contain both the value to predict (the target) and the inputs used to
predict it (the features). Keep identifiers and values learned after the outcome
out of the features.

## Train a model

1. Open **Machine learning → ML Models** and click **Train model**. The dialog
   has three steps: **Data**, **Model** and **Review**.
2. In **Data**, enter your query in **Training query** and set **Target column**
   to a column it returns. Set **Database** to keep the model in the intended
   database, or leave it empty for the current one.
3. Fill **Feature columns** with comma-separated input columns, or leave it
   empty to use every returned column except the target. Click **Next**.
4. In **Model**, enter **Model name**. **Version** shows whether this adds a
   new version to an existing model of that name or starts a new model.
5. Under **What to predict**, choose **Yes or no** for classification or
   **A number** for regression, then choose **Algorithm**.
6. Choose **Optimise for**. Classification and regression target a 70% training,
   15% validation and 15% test split. Set **Group rows by** in the Data step to
   keep every row for a customer or other entity in one set. Group sizes can
   change the exact shares. For **Over time**, specify the timestamp column
   and forecast horizon. **Advanced settings** accepts estimator hyperparameters.
   The time estimate uses the latest completed training run for this model.
   A first run shows **No estimate yet**.
7. Check **Review** and click **Train model**. The model appears in the list
   with its status, headline metric, endpoint calls and mean endpoint latency.

The training chip shows the version being trained. Its percentage weights loading, splitting the data, fitting, evaluation and registration by their duration in the model’s previous measured run. During loading it compares rows read with the previous input size. A first run shows **Training** without a percentage. Models trained before stage timing was recorded also show this label for their first measured run. To describe a model, open its row menu and choose **Edit description**.

**Predictions** counts rows scored over the last seven days, including batch runs.
For tree models that record feature importance, **Versions → Top features** shows the four highest weights for the selected version.

The prediction percentage compares that count with the previous seven days. **Serving**
counts models with an alias. The endpoint and batch counts show which serving
models handled each kind of prediction during the period.

## Versions and deploying

Click a model to open its versions. Select a row and use **Compare** to choose another version with recorded metrics. **Versions** lists each version with its
status and metrics. Select a version to compare it with the version its alias
serves. **Metrics**, **Serving** and **Lineage** show the latest scores, the
aliases that point at the model, and the query, features and settings it was
trained from.

**Deploy** moves the model's alias to the selected ready version, so every
caller that predicts through that alias uses it. A model with no alias cannot
be deployed from here: create an alias on **Aliases** first.

For classification, **Random Forest** is one available algorithm. Training can
fail if the query omits the target or a selected feature. A model record by
itself does not establish that training succeeded: check its version status.

The list also shows models trained through SQL, including clustering, anomaly
detection, and forecasting. The training form creates classification and
regression models. See [Machine learning with SQL](/docs/ai-ml/machine-learning-sql)
for complete examples of all five model types.

## Give a version an alias

Open **Aliases**, click **New alias** and choose the model and version, then
click **Save alias**. Aliases belong to the model's database: the same
name in another database identifies a different alias.

Changing an alias changes the version used by subsequent predictions. Check
its model, version, and database before using it.

## Predict

1. Open **Predict** and select the alias for the model you trained.
2. Supply values for the model's feature columns. Keep numbers numeric; use
   the original category text for categorical features.
3. Click **Run prediction** and inspect the result. Classification can include a
   probability for each class.
4. For batch prediction, supply a query that returns the required feature
   columns in **Prediction query** and click **Run batch prediction**. The
   result contains a prediction for each input row.

A prediction is an estimate. Check evaluation metrics and representative
examples before using it to make decisions.

## Share a model with a role

A model belongs to the person who trained it. Only they can change its
description or delete it. Other people can use it when their role is given
the **USAGE** privilege on it. An administrator gives it on the
[Roles](/docs/access-control/roles) page:

1. Open the role and click **Add privilege**.
2. Choose **Model** as the **Object type**.
3. Choose the **Database**. Choose the **Schema**, or **Any schema** when
   the model has none.
4. Type the model's name, or its ID when two people have a model with the
   same name there.
5. Click **Add privilege**.

To share every model in a schema or database, including models trained
later, choose **All models** or **Future models** under **Applies to**.

People working under that role, or under a role that contains it, can then:

- see the model in **ML Models** and open its versions and metrics;
- point one of their own aliases at a version of it on **Aliases**, and
  predict with that alias on **Predict**.

Only the role they are working under counts. A user with the
**ACCOUNTADMIN** role sees every model, so they can share it, but needs
**USAGE** like anyone else to predict with it. When the privilege is taken
away, the next prediction is refused.

## Limits and errors

- An alias must refer to a model version in the same database scope.
- **Model version not found** can indicate the wrong model, version, or database.
- Prediction inputs must include the features used in training.
- Deleting a model or alias can break workflows that use it. Remove only
  resources you no longer need.
- **Model not found** also appears for a model your active role cannot use.
- **The active role has no USAGE on this model** means you can see the model
  but your role has not been given the privilege to predict with it.
- **Only the model's owner can change or delete it**: ask the person who
  trained it.
- **Model access could not be checked; try again**: LakeSpace could not
  confirm your role's privileges, so it refused rather than guess.

The Best score card compares the model’s score with its preceding completed version when both report the same metric. In the version drawer, models trained from a Feature Group show the source view versions you can still access and the latest label date recorded when the training set was created.
