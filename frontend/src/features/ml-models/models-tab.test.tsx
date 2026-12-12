import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { ModelsTab } from './models-tab'

const models = [
  { model_id: 'a', model_name: 'Customer groups', model_type: 'clustering',
    predictions_7d: 1200000, previous_predictions_7d: 1100000, endpoint_calls_7d: 410000, latency_ms: 18,
    latest_status: 'READY', latest_version: 1, latest_metrics: { silhouette: 0.41 } },
  { model_id: 'b', model_name: 'Unusual orders', model_type: 'anomaly_detection',
    latest_status: 'FAILED', latest_version: 1 },
  { model_id: 'c', model_name: 'Next month', model_type: 'forecast',
    latest_status: 'ready', latest_version: 2 },
  { model_id: 'd', model_name: 'churn_model', model_type: 'classification', target_column: 'churned',
    latest_status: 'TRAINING', latest_version: 3 },
  { model_id: 'e', model_name: 'shared_scores', model_type: 'regression', access: 'usage',
    created_by: 'bo', latest_status: 'READY', latest_version: 1 },
]

vi.mock('@/lib/api-client', () => ({
  api: {
    get: vi.fn(async (path: string) =>
      path.startsWith('/ml/aliases')
        ? { aliases: path.includes('database_name') ? [] : [
            { alias_name: 'groups_prod', model_id: 'a', model_name: 'Customer groups', version: 1, created_at: null },
          ] }
        : { models, count: models.length }
    ),
  },
}))

it('shows measured prediction usage and keeps model types from SQL training', async () => {
  const screen = await render(<ModelsTab />)
  await expect.element(screen.getByText('1.2M', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('+9%', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('410K', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('18 ms', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('Anomaly detection', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('Forecasting', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('Classification · predicts churned')).toBeVisible()
  await expect.element(screen.getByText('Failed', { exact: true })).toBeVisible()
})

it('marks a model an alias points at as serving and filters to it', async () => {
  const screen = await render(<ModelsTab />)
  await expect.element(screen.getByText('Serving', { exact: true }).nth(1)).toBeVisible()
  await screen.getByRole('radio', { name: /Serving/ }).click()
  await expect.element(screen.getByText('Customer groups', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('Unusual orders')).not.toBeInTheDocument()
  await screen.getByRole('radio', { name: /Training/ }).click()
  await expect.element(screen.getByText('churn_model', { exact: true })).toBeVisible()
  await expect.element(screen.getByText('Customer groups', { exact: true })).not.toBeInTheDocument()
})

it('offers changes only on the models the caller owns', async () => {
  const screen = await render(<ModelsTab />)
  await screen.getByRole('button', { name: 'More for shared_scores' }).click()
  await expect.element(screen.getByRole('menuitem', { name: 'View versions' })).toBeVisible()
  await expect.element(screen.getByRole('menuitem', { name: 'Delete model' })).not.toBeInTheDocument()
  await expect.element(screen.getByRole('menuitem', { name: 'Edit description' })).not.toBeInTheDocument()
})
