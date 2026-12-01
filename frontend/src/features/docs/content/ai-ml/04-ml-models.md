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
6. Set **Held out for testing**, the share of rows kept aside to score the
   model. The default is 20%. **Hyperparameters** is optional JSON. Click
   **Next**.
7. Check **Review** and click **Train model**. The model appears in the list
   with its status, headline metric, training rows and feature count.

The cards above the list count the models an alias serves, the models that
are ready, and the best score among models that report the same metric. Use
**All**, **Serving** and **Training** or the search box to narrow the list.

## Versions and deploying

Click a model to open its versions. **Versions** lists each version with its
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

## Limits and errors

- An alias must refer to a model version in the same database scope.
- **Model version not found** can indicate the wrong model, version, or database.
- Prediction inputs must include the features used in training.
- Deleting a model or alias can break workflows that use it. Remove only
  resources you no longer need.
