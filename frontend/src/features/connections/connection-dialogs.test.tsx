import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import type { ConnectionSummary } from './api'
import {
  AddCatalogDialog,
  AddConnectionDialog,
  DropConnectionDialog,
} from './connection-dialogs'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const createConnection = vi.fn()
const createForeignCatalog = vi.fn()
const createInternalCatalog = vi.fn()
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  createConnection: (...args: unknown[]) => createConnection(...args),
  createForeignCatalog: (...args: unknown[]) => createForeignCatalog(...args),
  createInternalCatalog: (...args: unknown[]) => createInternalCatalog(...args),
}))

const connection = (overrides: Partial<ConnectionSummary> = {}): ConnectionSummary => ({
  name: 'sales_pg',
  connector_type: 'postgres',
  credential_source: 'managed',
  has_credentials: true,
  owner: 'lakespace_admin',
  comment: null,
  catalogs: [],
  created_at: null,
  updated_at: null,
  ...overrides,
})

beforeEach(() => {
  createConnection.mockReset()
  createForeignCatalog.mockReset()
  createInternalCatalog.mockReset()
  toast.success.mockReset()
  toast.warning.mockReset()
})

describe('AddConnectionDialog', () => {
  it('builds the endpoint from the address fields and masks the password', async () => {
    createConnection.mockResolvedValue(connection())
    await render(<AddConnectionDialog open onOpenChange={() => {}} />)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabelText('Name', { exact: true }).fill('sales_pg')
    await page.getByLabelText('Host', { exact: true }).fill('db')
    await page.getByLabelText('Port (optional)').fill('5433')
    await page.getByLabelText('Database', { exact: true }).fill('sales')
    await page.getByLabelText('Username', { exact: true }).fill('reader')
    const password = page.getByLabelText('Password', { exact: true })
    await expect.element(password).toHaveAttribute('type', 'password')
    await password.fill('pw')
    await page.getByRole('button', { name: 'Add connection' }).click()
    expect(createConnection).toHaveBeenCalledWith({
      name: 'sales_pg',
      connector_type: 'postgres',
      endpoint: 'db:5433/sales',
      comment: undefined,
      credentials: { username: 'reader', password: 'pw' },
    })
  })

  it('asks Snowflake for its account, database, warehouse, and an access token', async () => {
    createConnection.mockResolvedValue(connection({ connector_type: 'snowflake' }))
    await render(<AddConnectionDialog open onOpenChange={() => {}} />)
    await page.getByRole('radio', { name: 'Snowflake' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabelText('Name', { exact: true }).fill('sales_sf')
    await page.getByLabelText('Account', { exact: true }).fill('ORG-ACCT')
    await page.getByLabelText('Database', { exact: true }).fill('ANALYTICS')
    await page.getByLabelText('Warehouse', { exact: true }).fill('WH')
    await page.getByLabelText('Role (optional)').fill('READER')
    await page.getByLabelText('User', { exact: true }).fill('LAKESPACE_SVC')
    await page.getByLabelText('Programmatic access token').fill('pat')
    await page.getByRole('button', { name: 'Add connection' }).click()
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({
      connector_type: 'snowflake',
      endpoint: 'ORG-ACCT/ANALYTICS?warehouse=WH&role=READER',
      credentials: { username: 'LAKESPACE_SVC', password: 'pat' },
    }))
  })

  it('offers exactly the supported sources', async () => {
    await render(<AddConnectionDialog open onOpenChange={() => {}} />)
    for (const label of ['StarRocks', 'PostgreSQL', 'Snowflake', 'Iceberg']) {
      await expect.element(page.getByRole('radio', { name: label })).toBeVisible()
    }
    for (const label of ['MySQL', 'Kafka']) {
      await expect.element(page.getByRole('radio', { name: label })).not.toBeInTheDocument()
    }
  })

  it('asks Iceberg for the catalog URI, storage settings and a storage key', async () => {
    createConnection.mockResolvedValue(connection({ connector_type: 'iceberg' }))
    await render(<AddConnectionDialog open onOpenChange={() => {}} />)
    await page.getByRole('radio', { name: 'Iceberg' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabelText('Name', { exact: true }).fill('lake_rest')
    await page.getByLabelText('Catalog URI').fill('http://iceberg-rest:8181')
    await page.getByLabelText('Storage endpoint (optional)').fill('http://object-store:9000')
    await page.getByLabelText('Storage region (optional)').fill('us-east-1')
    await page.getByLabelText('Access key ID').fill('AKIA')
    const secret = page.getByLabelText('Secret access key')
    await expect.element(secret).toHaveAttribute('type', 'password')
    await secret.fill('secret')
    await page.getByRole('button', { name: 'Add connection' }).click()
    expect(createConnection).toHaveBeenCalledWith({
      name: 'lake_rest',
      connector_type: 'iceberg',
      endpoint:
        'http://iceberg-rest:8181?s3_endpoint=http%3A%2F%2Fobject-store%3A9000&s3_region=us-east-1',
      comment: undefined,
      credentials: { username: 'AKIA', password: 'secret' },
    })
  })

  it('opens on details for a source picked beforehand and goes back to the type', async () => {
    await render(<AddConnectionDialog open onOpenChange={() => {}} initialType='snowflake' />)
    await expect
      .element(page.getByRole('heading', { name: 'New Snowflake connection' }))
      .toBeVisible()
    await expect.element(page.getByLabelText('Account', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Back' }).click()
    await expect.element(page.getByRole('radio', { name: 'Snowflake' })).toBeChecked()
    await expect.element(page.getByLabelText('Account', { exact: true })).not.toBeInTheDocument()
  })

  it('shows the server error in the dialog and keeps it open', async () => {
    const { ApiError } = await import('@/lib/api-client')
    createConnection.mockRejectedValue(
      new ApiError(400, 'The gateway could not verify the PostgreSQL connection', {})
    )
    const onOpenChange = vi.fn()
    await render(<AddConnectionDialog open onOpenChange={onOpenChange} />)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabelText('Name', { exact: true }).fill('qa_conn_pg')
    await page.getByLabelText('Host', { exact: true }).fill('qa-unreachable.invalid')
    await page.getByLabelText('Database', { exact: true }).fill('qa_db')
    await page.getByLabelText('Username', { exact: true }).fill('reader')
    await page.getByLabelText('Password', { exact: true }).fill('pw')
    await page.getByRole('button', { name: 'Add connection' }).click()
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(
        'Could not add the connection: The gateway could not verify the PostgreSQL connection'
      )
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(toast.success).not.toHaveBeenCalled()
    createConnection.mockResolvedValue(connection({ name: 'qa_conn_pg' }))
    await page.getByRole('button', { name: 'Add connection' }).click()
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps Add disabled until the name is a valid identifier', async () => {
    await render(<AddConnectionDialog open onOpenChange={() => {}} />)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByLabelText('Name', { exact: true }).fill('1-bad')
    await expect
      .element(page.getByText('Use letters, digits, and underscores, starting with a letter.'))
      .toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Add connection' })).toBeDisabled()
  })
})

describe('AddCatalogDialog', () => {
  it('adds a LakeSpace (internal) catalog, the default, from a name alone', async () => {
    createInternalCatalog.mockResolvedValue({ success: true })
    const onCreated = vi.fn()
    await render(
      <AddCatalogDialog open onOpenChange={() => {}} connections={[]} onCreated={onCreated} />
    )
    await expect.element(page.getByRole('radio', { name: 'LakeSpace (internal)' })).toBeChecked()
    await expect.element(page.getByLabelText('Connection')).not.toBeInTheDocument()
    await expect.element(page.getByLabelText('Host', { exact: true })).not.toBeInTheDocument()
    await page.getByLabelText('Catalog name').fill('sales')
    await page.getByRole('button', { name: 'Add catalog' }).click()

    expect(createInternalCatalog).toHaveBeenCalledWith({ name: 'sales' })
    expect(createConnection).not.toHaveBeenCalled()
    expect(createForeignCatalog).not.toHaveBeenCalled()
    expect(onCreated).toHaveBeenCalledWith('sales')
    expect(toast.success).toHaveBeenCalledWith('Catalog "sales" added')
  })

  it('says what the engine could not do when the catalog is added', async () => {
    const warning =
      'database sales was created, but USAGE and CREATE SCHEMA on it could not be granted to role analyst; ask an administrator to grant them'
    createInternalCatalog.mockResolvedValue({ success: true, name: 'sales', warning })
    const onCreated = vi.fn()
    await render(
      <AddCatalogDialog open onOpenChange={() => {}} connections={[]} onCreated={onCreated} />
    )
    await page.getByLabelText('Catalog name').fill('sales')
    await page.getByRole('button', { name: 'Add catalog' }).click()

    expect(onCreated).toHaveBeenCalledWith('sales')
    expect(toast.warning).toHaveBeenCalledWith('Catalog "sales" added', { description: warning })
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('takes a lower-case name for an internal catalog', async () => {
    await render(<AddCatalogDialog open onOpenChange={() => {}} connections={[]} />)
    await page.getByLabelText('Catalog name').fill('Sales')
    await expect
      .element(page.getByText('Use lower-case letters, digits, and underscores', { exact: false }))
      .toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Add catalog' })).toBeDisabled()
  })

  it('offers LakeSpace first, then PostgreSQL, the one source the gateway links', async () => {
    await render(<AddCatalogDialog open onOpenChange={() => {}} connections={[]} />)
    const labels = (await page.getByRole('radio').all()).map((radio) =>
      radio.element().getAttribute('id'),
    )
    expect(labels).toEqual(['catalog-source-internal', 'catalog-source-postgres'])
  })

  it('never offers a Snowflake connection as a catalog', async () => {
    await render(
      <AddCatalogDialog
        open
        onOpenChange={() => {}}
        connections={[connection({ name: 'wh', connector_type: 'snowflake' })]}
        initialConnection='wh'
      />
    )
    await expect.element(page.getByRole('radio', { name: 'Snowflake' })).not.toBeInTheDocument()
    await expect
      .element(page.getByRole('radio', { name: 'LakeSpace (internal)' }))
      .toBeChecked()
  })

  it('registers a new connection, then the catalog over it', async () => {
    createConnection.mockResolvedValue(connection({ name: 'shop_pg_conn' }))
    createForeignCatalog.mockResolvedValue({ name: 'shop_pg' })
    const onCreated = vi.fn()
    await render(
      <AddCatalogDialog open onOpenChange={() => {}} connections={[]} onCreated={onCreated} />
    )
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    await page.getByLabelText('Catalog name').fill('shop_pg')
    await page.getByLabelText('Host', { exact: true }).fill('pg-host')
    await page.getByLabelText('Database', { exact: true }).fill('shop')
    await page.getByLabelText('Username', { exact: true }).fill('reader')
    await page.getByLabelText('Password', { exact: true }).fill('pw')
    await page.getByRole('button', { name: 'Add catalog' }).click()

    expect(createConnection).toHaveBeenCalledWith({
      name: 'shop_pg_conn',
      connector_type: 'postgres',
      endpoint: 'pg-host/shop',
      credentials: { username: 'reader', password: 'pw' },
    })
    expect(createForeignCatalog).toHaveBeenCalledWith({
      name: 'shop_pg', connection: 'shop_pg_conn', comment: undefined,
    })
    expect(createInternalCatalog).not.toHaveBeenCalled()
    expect(onCreated).toHaveBeenCalledWith('shop_pg')
  })

  it('reuses an existing connection of the chosen type without new credentials', async () => {
    createForeignCatalog.mockResolvedValue({ name: 'pg_shop' })
    await render(
      <AddCatalogDialog
        open
        onOpenChange={() => {}}
        connections={[connection({ name: 'shop_pg' })]}
        initialConnection='shop_pg'
      />
    )
    await page.getByLabelText('Catalog name').fill('pg_shop')
    await expect.element(page.getByLabelText('Host', { exact: true })).not.toBeInTheDocument()
    await page.getByRole('button', { name: 'Add catalog' }).click()
    expect(createConnection).not.toHaveBeenCalled()
    expect(createForeignCatalog).toHaveBeenCalledWith({
      name: 'pg_shop', connection: 'shop_pg', comment: undefined,
    })
  })

  it('never offers a connection without credentials', async () => {
    await render(
      <AddCatalogDialog
        open
        onOpenChange={() => {}}
        connections={[connection({ name: 'missing', has_credentials: false })]}
        initialConnection='missing'
      />
    )
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    // Falls back to a new connection: the address fields are shown.
    await expect.element(page.getByLabelText('Host', { exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Add catalog' })).toBeDisabled()
  })
})

describe('A Kafka connection left from before', () => {
  it('is never offered as a catalog source', async () => {
    await render(
      <AddCatalogDialog
        open
        onOpenChange={() => {}}
        connections={[connection({ name: 'events_kafka', connector_type: 'kafka' })]}
      />
    )
    await expect.element(page.getByRole('radio', { name: 'PostgreSQL' })).toBeVisible()
    await expect.element(page.getByRole('radio', { name: 'Kafka' })).not.toBeInTheDocument()
  })
})

describe('DropConnectionDialog', () => {
  it('will not remove a connection that catalogs still use', async () => {
    await render(
      <DropConnectionDialog
        connection={connection({ catalogs: ['sales'] })}
        onOpenChange={() => {}}
      />
    )
    await expect.element(page.getByText('Catalogs sales use it. Drop them first.')).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Remove' })).toBeDisabled()
  })
})
