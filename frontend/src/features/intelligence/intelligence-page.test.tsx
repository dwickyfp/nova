import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { IntelligencePage } from "./intelligence-page";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, ...props }: React.ComponentProps<'a'> & {
    to: string; params?: { viewId: string };
  }) => <a href={params ? to.replace('$viewId', encodeURIComponent(params.viewId)) : to} {...props}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/components/layout/header", () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
}));

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api-client')>(), api: mocks,
}));

const featureOverview = (name: string, entityId: string) => ({ features: 1, views: [{
  name, entity_id: entityId, features: 1, age_seconds: 900, built_at: null, online: false,
  owner: "ML_ENG", status: "fresh", models: 0, schedule: null,
}] });
const featureView = (name: string, entityId: string) => ({
  name, entity_id: entityId, source_relation: "LAKESPACE_SYSTEM.events", feature_columns: ["orders_30d"],
  active_version: 2, status: "ACTIVE", schedule: null,
});

function renderIntelligence(section: "entities" | "search" | "semantic" | "features" = "search", semanticViewId?: string) {
  return render(
    <QueryClientProvider client={new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })}>
      <IntelligencePage section={section} semanticViewId={semanticViewId} />
    </QueryClientProvider>,
  );
}

describe("LakeSpace Intelligence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/explorer/catalogs") return { catalogs: [{
        name: "lake", type: "internal", comment: null,
        databases: ["LAKESPACE_SYSTEM"],
      }] };
      if (path === "/explorer/databases/LAKESPACE_SYSTEM?catalog=lake") return {
        database: "LAKESPACE_SYSTEM", tables: [
          { name: "catalog" }, { name: "labels" },
        ], views: [],
      };
      if (path === "/explorer/databases/LAKESPACE_SYSTEM/tables/catalog?catalog=lake") return {
        database: "LAKESPACE_SYSTEM", table: "catalog",
        columns: [{ name: "id" }, { name: "body" }],
      };
      if (path === "/explorer/databases/LAKESPACE_SYSTEM/tables/labels?catalog=lake") return {
        database: "LAKESPACE_SYSTEM", table: "labels",
        columns: [{ name: "customer_id" }, { name: "label_ts" }, { name: "churn" }],
      };
      if (path === "/stages") return { stages: [], count: 0 };
      if (path === "/ai/providers") return { providers: [] };
      if (path === "/ai/search") return [{
        name: "docs", source_relation: "LAKESPACE_SYSTEM.docs", model_alias: "lakespace.embedding.default",
        active_version: 1, status: "ACTIVE",
      }];
      if (path === "/ai/search/docs") return {
        versions: [{ version: 1, build_status: "ACTIVE" }],
      };
      return [];
    });
    mocks.post.mockResolvedValue({
      version: 1, mode: "HYBRID",
      hits: [{ source_key: "[1]", content: "running shoe", score: 0.1 }],
    });
  });

  it.each([
    ["search", "AI Search", "/ai/search"],
    ["semantic", "Semantic Views", "/semantic-views"],
    ["features", "Feature Store", "/features/overview"],
    ["entities", "Entities", "/entities"],
  ] as const)("shows only the %s page for its sidebar route", async (section, title, endpoint) => {
    const screen = await renderIntelligence(section);
    await expect.element(screen.getByRole("heading", { level: 1, name: title })).toBeVisible();
    expect(screen.getByRole("navigation", { name: "Intelligence sections" }).elements()).toHaveLength(0);
    await expect.poll(() => mocks.get.mock.calls.some(([path]) => path === endpoint)).toBe(true);
    const unrelated = ["/ai/search", "/semantic-views", "/features/overview", "/entities"]
      .filter((path) => path !== endpoint && !(section === "features" && path === "/entities"));
    expect(mocks.get.mock.calls.some(([path]) => unrelated.includes(path))).toBe(false);
  });

  it("opens a Semantic View on its own detail route", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => path === "/semantic-views"
      ? [{ id: "sv1", name: "sales_360", database_name: "LAKESPACE_DEMO",
        active_version: 1, status: "ACTIVE" }]
      : defaultGet?.(path));
    const screen = await renderIntelligence("semantic");
    const viewLink = screen.getByRole("link", { name: /sales_360/ });
    await expect.element(viewLink).toHaveAttribute("href", "/semantic-views/sv1");
    expect(screen.getByRole("region", { name: "Semantic View details" }).elements()).toHaveLength(0);
    expect(mocks.get.mock.calls.some(([path]) => path === "/semantic-views/sv1")).toBe(false);
  });

  it("shows a recoverable error instead of view actions when a detail URL cannot load", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => path === "/semantic-views/missing"
      ? Promise.reject(new Error("Missing view")) : defaultGet?.(path));
    const screen = await renderIntelligence("semantic", "missing");
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Could not load this Semantic View.");
    await expect.element(screen.getByRole("link", { name: "All Semantic Views" })).toHaveAttribute("href", "/semantic-views");
    expect(screen.getByText("Manage this view").elements()).toHaveLength(0);
  });

  it("queries an index and shows each hit with its title, snippet and key", async () => {
    mocks.post.mockResolvedValue({
      version: 1, mode: "HYBRID", elapsed_ms: 42,
      hits: [{ source_key: '["policies/returns.md"]', content: "Returns policy Items can be returned",
        score: 0.91, columns: { title: "Returns policy", body: "Items can be returned" } }],
    });
    const screen = await renderIntelligence();
    await expect.element(screen.getByRole("cell", { name: "LAKESPACE_SYSTEM.docs" })).toBeVisible();
    await userEvent.fill(screen.getByRole("textbox", { name: "Search query" }), "refund");
    await userEvent.click(screen.getByRole("button", { name: "Search", exact: true }));
    await expect.element(screen.getByText("1 result in docs · 42 ms")).toBeVisible();
    await expect.element(screen.getByText("Returns policy")).toBeVisible();
    await expect.element(screen.getByText("Items can be returned")).toBeVisible();
    await expect.element(screen.getByText("policies/returns.md")).toBeVisible();
    await expect.element(screen.getByText("Match 0.91")).toBeVisible();
    expect(mocks.post).toHaveBeenCalledWith("/ai/search/docs/query", { query: "refund", mode: "HYBRID" });
  });

  it("searches each ready index in its own mode and groups the hits", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => path === "/ai/search" ? [
      { name: "docs", source_relation: "SALES.docs", active_version: 2, model_alias: "embed" },
      { name: "notes", source_relation: "SALES.notes", active_version: 1, model_alias: null },
      { name: "building", source_relation: "SALES.logs", active_version: null, building: true },
    ] : defaultGet?.(path));
    const screen = await renderIntelligence();
    await userEvent.click(screen.getByRole("button", { name: "Index", exact: true }));
    await userEvent.click(page.getByRole("option", { name: "Search all indexes" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Search query" }), "refund");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("1 result in notes")).toBeVisible();
    await expect.element(screen.getByText("1 result in docs")).toBeVisible();
    expect(mocks.post.mock.calls).toEqual([
      ["/ai/search/docs/query", { query: "refund", mode: "HYBRID" }],
      ["/ai/search/notes/query", { query: "refund", mode: "LEXICAL" }],
    ]);
  });

  it("searches an index built without an embedding model by text match", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => path === "/ai/search"
      ? [{ name: "notes", source_relation: "SALES.notes", model_alias: null,
        active_version: 1, status: "ACTIVE", indexed_rows: 4410, refreshed_at: null }]
      : defaultGet?.(path));
    const screen = await renderIntelligence();
    await expect.element(screen.getByRole("cell", { name: "4,410" })).toBeVisible();
    await userEvent.fill(screen.getByRole("textbox", { name: "Search query" }), "refund");
    await userEvent.keyboard("{Enter}");
    expect(mocks.post).toHaveBeenCalledWith("/ai/search/notes/query", {
      query: "refund", mode: "LEXICAL",
    });
  });

  it("shows an index that is still building as Indexing and keeps it from being searched", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => path === "/ai/search"
      ? [{ name: "pending", source_relation: "SALES.docs", model_alias: null,
        active_version: null, status: "ACTIVE", building: true }]
      : defaultGet?.(path));
    const screen = await renderIntelligence();
    await expect.element(screen.getByText("Indexing", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("cell", { name: "Building" })).toBeVisible();
    await expect.element(screen.getByText(/no searchable version yet/)).toBeVisible();
    await userEvent.fill(screen.getByRole("textbox", { name: "Search query" }), "shoe");
    await expect.element(screen.getByRole("button", { name: "Search", exact: true })).toBeDisabled();
  });

  it("rebuilds and deletes an index from its row menu", async () => {
    mocks.post.mockResolvedValue({});
    const screen = await renderIntelligence();
    await userEvent.click(screen.getByRole("button", { name: "Actions for docs" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rebuild" }));
    await expect.poll(() => mocks.post.mock.calls.some(([path]) => path === "/ai/search/docs/rebuild")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Actions for docs" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete index" }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
  });

  it("creates a lexical index from labeled fields", async () => {
    const screen = await renderIntelligence();
    await userEvent.click(screen.getByRole("button", { name: "New index" }));
    // 17b: the form opens in a dialog; column pickers open over it.
    const createDialog = page.getByRole("dialog", { name: "New search index" });
    await expect.element(createDialog).toBeVisible();
    const onlyTheDialog = () =>
      expect.poll(() => page.getByRole("dialog").elements().length).toBe(1);
    await userEvent.click(screen.getByRole("button", { name: /A table column/ }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Name", exact: true }), "catalog");
    await userEvent.click(screen.getByRole("button", { name: "Source relation database" }));
    await userEvent.click(screen.getByRole("button", { name: "lake.LAKESPACE_SYSTEM", exact: true }));
    // A closing popover returns focus to its trigger and would dismiss the next
    // one, so let it unmount before opening another.
    await onlyTheDialog();
    await userEvent.click(screen.getByRole("button", { name: "Source relation relation" }));
    await userEvent.click(screen.getByRole("button", { name: "catalog", exact: true }));
    await onlyTheDialog();
    await userEvent.click(screen.getByRole("button", { name: "Key columns" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "id", exact: true }));
    await userEvent.keyboard("{Escape}");
    // Wait for the closing popover to unmount, so only one column list exists.
    await onlyTheDialog();
    await userEvent.click(screen.getByRole("button", { name: "Search text columns" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "body", exact: true }));
    await userEvent.keyboard("{Escape}");
    await onlyTheDialog();
    await userEvent.click(screen.getByRole("button", { name: "Create index" }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    await expect.element(createDialog).not.toBeInTheDocument();
    expect(mocks.post).toHaveBeenCalledWith("/ai/search", expect.objectContaining({
      name: "catalog", source_relation: "lake.LAKESPACE_SYSTEM.catalog", key_columns: ["id"],
      content_columns: ["body"], model_alias: null,
    }));
  });

  it("trains from a selected Feature Group with its entity keys", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/entities") return [{ id: "e1", name: "customer",
        relation: "LAKESPACE_SYSTEM.customers", key_columns: ["customer_id"] }];
      if (path === "/features/groups") return [{
        name: "customer_features", entity_id: "e1", active_version: 2, status: "ACTIVE",
      }];
      if (path === "/features/overview") return featureOverview("customer_activity", "e1");
      if (path === "/features/views/customer_activity") return featureView("customer_activity", "e1");
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("features");
    await userEvent.click(screen.getByRole("button", { name: "customer_activity" }));
    await expect.element(screen.getByLabelText("Feature Groups").getByText("Version 2")).toBeVisible();
    // The sheet slides in for 500 ms. A click while it moves can land on the
    // backdrop, which closes the sheet, so let it come to rest first.
    const sheet = page.getByRole("dialog").element();
    await Promise.all(sheet.getAnimations().map((animation) => animation.finished));
    await userEvent.click(screen.getByRole("button", { name: /customer_features/ }));
    await userEvent.click(screen.getByRole("button", { name: "Label table database" }));
    await userEvent.click(screen.getByRole("button", { name: "lake.LAKESPACE_SYSTEM" }));
    // A closing popover returns focus to its trigger and would dismiss the next
    // one, so let it unmount before opening another.
    await expect.element(screen.getByRole("textbox", { name: "Search label table database" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Label table relation" }));
    await userEvent.click(screen.getByRole("button", { name: "labels" }));
    await expect.element(screen.getByRole("textbox", { name: "Search label table relation" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Label timestamp column" }));
    await userEvent.click(screen.getByRole("button", { name: "label_ts" }));
    await userEvent.keyboard("{Escape}");
    // Wait for the closing popover to unmount, so only one column list exists.
    await expect.element(screen.getByRole("textbox", { name: "Search label timestamp column" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Target column" }));
    await userEvent.click(screen.getByRole("button", { name: "churn", exact: true }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Model name" }), "churn_model");
    await userEvent.click(screen.getByRole("button", { name: "Train model" }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    expect(mocks.post).toHaveBeenCalledWith("/features/groups/customer_features/train",
      expect.objectContaining({
        entity_keys: ["customer_id"], model_name: "churn_model", target_column: "churn",
      }));
  });

  it("looks up a Feature Group using every registered entity key", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/entities") return [{ id: "e2", name: "account",
        relation: "LAKESPACE_SYSTEM.accounts", key_columns: ["tenant_id", "account_id"] }];
      if (path === "/features/groups") return [{
        name: "account_features", entity_id: "e2", active_version: 1, status: "ACTIVE",
      }];
      if (path === "/features/overview") return featureOverview("account_activity", "e2");
      if (path === "/features/views/account_activity") return featureView("account_activity", "e2");
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("features");
    await userEvent.click(screen.getByRole("button", { name: "account_activity" }));
    await userEvent.click(screen.getByRole("button", { name: /account_features/ }));
    await userEvent.fill(screen.getByRole("textbox", { name: "tenant_id" }), "north");
    await userEvent.fill(screen.getByRole("textbox", { name: "account_id" }), "42");
    await userEvent.click(screen.getByRole("button", { name: "Look up" }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    expect(mocks.post).toHaveBeenCalledWith("/features/groups/account_features/lookup", {
      entity_key: { tenant_id: "north", account_id: "42" },
    });
  });

  it("shows Semantic View regression evidence before an acknowledged publish", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{
        id: "sv1", name: "sales_360", database_name: "LAKESPACE_DEMO",
        active_version: 1, status: "ACTIVE",
      }];
      if (path === "/semantic-views/sv1") return {
        id: "sv1", name: "sales_360", database_name: "LAKESPACE_DEMO",
        active_version: 1, status: "ACTIVE", versions: [
          { version: 2, status: "VALIDATED", definition: {
            metrics: [{ name: "total_revenue" }], datasets: [],
          }, validation: { valid: true, errors: [], warnings: [], regression: {
            changed: 1, cases: [{ verified_query_id: "revenue",
              question: "Total revenue?", status: "result_changed" }],
          } } },
        ],
      };
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("semantic", "sv1");
    await screen.getByRole("tab", { name: /^Versions/ }).click();
    await userEvent.click(screen.getByRole("row", { name: /^Version 2/ }));
    await expect.element(screen.getByText("Total revenue?: answer changed")).toBeVisible();
    await userEvent.click(screen.getByRole("checkbox", {
      name: "I reviewed the changed answers",
    }));
    await userEvent.click(screen.getByRole("button", { name: "Make live", exact: true }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    expect(mocks.post).toHaveBeenCalledWith(
      "/semantic-views/sv1/versions/2/publish",
      { acknowledge_regressions: true },
    );
  });

  it("opens a saved Semantic View definition as a valid new Ossie draft", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{
        id: "sv1", name: "sales_360", database_name: "LAKESPACE_DEMO",
        active_version: 1, status: "ACTIVE",
      }];
      if (path === "/semantic-views/sv1") return {
        id: "sv1", name: "sales_360", active_version: 1, versions: [{ version: 1, status: "ACTIVE", validation: null,
          definition: { name: "sales_360", datasets: [{ name: "orders",
            source: "LAKESPACE_DEMO.orders", fields: [{ name: "amount", expression: "amount" }] }],
          metrics: [{ name: "total", expression: "SUM(orders.amount)" }] },
        }],
      };
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("semantic", "sv1");
    await userEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const editor = screen.getByRole("textbox", { name: "Edit sales_360.yaml" });
    await expect.element(editor).toBeVisible();
    const text = (editor.element() as HTMLTextAreaElement).value;
    // The stored definition opens as Ossie YAML in the dialect form the parser needs.
    expect(text).toContain("            - dialect: ANSI_SQL\n              expression: amount");
    expect(text).toContain("          expression: 'SUM(orders.amount)'");
    await userEvent.fill(editor, `${text}description: Orders\n`);
    await userEvent.fill(screen.getByRole("textbox", { name: "What changed" }), "Described the view");
    await userEvent.click(screen.getByRole("button", { name: "Save as draft" }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    expect(mocks.post).toHaveBeenCalledWith("/semantic-views/sv1/versions", {
      definition: `${text}description: Orders\n`, change_note: "Described the view",
    });
  });

  it("queries a Semantic View with selected metrics, dimensions, and named filters", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{
        id: "sv1", name: "sales_360", database_name: "LAKESPACE_DEMO",
        active_version: 1, status: "ACTIVE",
      }];
      if (path === "/semantic-views/sv1") return {
        active_version: 1, versions: [{ version: 1, status: "ACTIVE", validation: null,
          definition: { metrics: [{ name: "total_revenue" }],
            named_filters: [{ name: "completed_orders" }],
            datasets: [{ name: "customers", fields: [
              { name: "country", kind: "dimension" },
            ] }] },
        }],
      };
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("semantic", "sv1");
    await screen.getByRole("tab", { name: "Overview" }).click();
    await userEvent.click(screen.getByRole("button", { name: "Numbers" }));
    await userEvent.click(screen.getByText("total_revenue", { exact: true }).last());
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Break down by" }));
    await userEvent.click(screen.getByText("customers.country", { exact: true }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Filters" }));
    await userEvent.click(screen.getByText("completed_orders", { exact: true }).last());
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Show results" }));
    await expect.poll(() => mocks.post.mock.calls.length).toBe(1);
    expect(mocks.post).toHaveBeenCalledWith("/semantic-views/sv1/query", {
      metrics: ["total_revenue"], dimensions: ["customers.country"],
      named_filters: ["completed_orders"], version: null,
    });
  });

  it("inspects a View definition, quality report, and question preview", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{
        id: "sv1", name: "sales_360", catalog_name: "default_catalog",
        database_name: "LAKESPACE_DEMO", schema_name: "", owner_name: "lakespace_admin",
        active_version: 1, status: "ACTIVE", created_at: "2026-09-24T00:00:00Z",
        updated_at: "2026-09-24T00:00:00Z",
      }];
      if (path === "/semantic-views/sv1") return {
        id: "sv1", name: "sales_360", catalog_name: "default_catalog",
        database_name: "LAKESPACE_DEMO", schema_name: "", owner_name: "lakespace_admin",
        active_version: 1, status: "ACTIVE", created_at: "2026-09-24T00:00:00Z",
        updated_at: "2026-09-24T00:00:00Z", versions: [{
          version: 1, status: "ACTIVE", fingerprint: "fingerprint-1", validation: null,
          definition: {
            name: "sales_360", description: "Sales measures", hierarchies: { location: ["country", "city"] },
            datasets: [{ name: "orders", source: "LAKESPACE_DEMO.orders", grain: { keys: ["id"] },
              unique_keys: [["id", "region"]],
              fields: [{ name: "region", datatype: "String", expression: "region", dimension: {},
                sample_values: ["West"] }] }],
            metrics: [{ name: "revenue", expression: "SUM(orders.amount)",
              dependencies: ["gross_revenue"] }],
            relationships: [{ name: "order_customer", from: "orders", to: "customers",
              from_columns: ["customer_id"], to_columns: ["id"] }],
            named_filters: [{ name: "completed", expression: "status = 'complete'" }],
            verified_queries: [{ verified_query_id: "q1", question: "Revenue?",
              semantic_plan: {}, verified_sql: "SELECT SUM(amount) FROM orders" }],
          },
        }],
      };
      if (path === "/semantic-views/sv1/versions/1/quality") return {
        view_id: "sv1", version: 1, model_fingerprint: "fingerprint-1", valid: true,
        errors: [], findings: [{ code: "MISSING_SYNONYM", severity: "warning",
          message: "Add a synonym", object_name: "revenue" }],
        quality: { dataset_count: 1 }, verified_queries: [], quality_lab: null,
      };
      return defaultGet?.(path);
    });
    mocks.post.mockImplementation(async (path: string) => {
      if (path === "/semantic-views/sv1/versions/1/preview") return {
        view_id: "sv1", version: 1, model_fingerprint: "fingerprint-1",
        semantic_plan: { metrics: ["revenue"] }, generated_sql: "SELECT SUM(amount) FROM orders",
        plan_source: "model_planner", relationship_path: ["orders"], warnings: [],
      };
      return {};
    });

    const screen = await renderIntelligence("semantic", "sv1");
    await expect.element(screen.getByRole("row", { name: "revenue" })).toBeVisible();
    await expect.element(screen.getByRole("complementary", { name: "Metric revenue" })).toBeVisible();
    await screen.getByRole("tab", { name: /^Dimensions/ }).click();
    await expect.element(screen.getByText("orders.region", { exact: true })).toBeVisible();
    await screen.getByRole("tab", { name: /^Relationships/ }).click();
    await expect.element(screen.getByText("orders.customer_id = customers.id", { exact: true })).toBeVisible();
    await screen.getByRole("tab", { name: "YAML", exact: true }).click();
    const yaml = screen.getByRole("region", { name: "sales_360.yaml, read only" });
    await expect.element(yaml.getByText("source: LAKESPACE_DEMO.orders")).toBeVisible();
    await expect.element(yaml.getByText("unique_keys:")).toBeVisible();
    await expect.element(yaml.getByText("location: [country, city]")).toBeVisible();
    await expect.element(yaml.getByText("dependencies: [gross_revenue]")).toBeVisible();
    await screen.getByRole("tab", { name: "Try and improve" }).click();
    await screen.getByRole("tab", { name: "Approved examples" }).click();
    await expect.element(screen.getByText("Revenue?", { exact: true })).toBeVisible();
    await screen.getByRole("tab", { name: "Health check" }).click();
    await expect.element(screen.getByText("Add a synonym")).toBeVisible();
    await screen.getByRole("tab", { name: "Try a question" }).click();
    await screen.getByRole("textbox", { name: "Business question" }).fill("Revenue?");
    await screen.getByRole("button", { name: "Try question" }).click();
    await expect.element(screen.getByRole("heading", { name: "How this view would answer" })).toBeVisible();
    await screen.getByText("Technical details").click();
    await expect.element(screen.getByText("SELECT SUM(amount) FROM orders", { exact: true })).toBeVisible();
    expect(mocks.post).toHaveBeenCalledWith("/semantic-views/sv1/versions/1/preview", { question: "Revenue?" });
  });

  it("keeps Semantic View details within a narrow viewport", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{ id: "sv1", name: "sales_360",
        database_name: "LAKESPACE_DEMO", active_version: 1, status: "ACTIVE" }];
      if (path === "/semantic-views/sv1") return { id: "sv1", name: "sales_360",
        database_name: "LAKESPACE_DEMO", active_version: 1, status: "ACTIVE",
        versions: [{ version: 1, status: "ACTIVE", definition: {
          datasets: [{ name: "orders", source: "LAKESPACE_DEMO.orders",
            fields: [{ name: "long_field_name", datatype: "String",
              expression: "a_long_expression_that_requires_horizontal_table_scrolling" }] }],
          metrics: [], relationships: [], named_filters: [],
        }, validation: null }],
      };
      return defaultGet?.(path);
    });
    await page.viewport(320, 640);
    try {
      const screen = await renderIntelligence("semantic", "sv1");
      await screen.getByRole("tab", { name: "YAML", exact: true }).click();
      await expect.element(screen.getByText("source: LAKESPACE_DEMO.orders")).toBeInTheDocument();
      const surface = screen.getByRole("region", { name: "Semantic View details" }).element();
      expect(surface.getBoundingClientRect().right).toBeLessThanOrEqual(320);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
    } finally {
      await page.viewport(1280, 720);
    }
  });

  it("keeps an unsupported imported View readable while requiring a new supported version", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    const original = { version: "1.0", name: "legacy_sales",
      semantic_model: [{ name: "legacy_orders" }], datasets: { legacy_orders: { table: "orders" } },
      metrics: { revenue: { sql: "SUM(amount)" } } };
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{ id: "legacy-1", name: "legacy_sales",
        catalog_name: "default_catalog", database_name: "LAKESPACE_SYSTEM", schema_name: "",
        owner_name: "owner", visibility: "PRIVATE", active_version: null, status: "DRAFT" }];
      if (path === "/semantic-views/legacy-1") return { id: "legacy-1", name: "legacy_sales",
        catalog_name: "default_catalog", database_name: "LAKESPACE_SYSTEM", schema_name: "",
        owner_name: "owner", visibility: "PRIVATE", active_version: null, status: "DRAFT",
        versions: [{ version: 1, status: "DRAFT", definition: {
          ...original, verified_queries: [{ question: "Old revenue?", semantic_plan: {},
            verified_sql: "SELECT SUM(amount) FROM orders" }],
        }, validation: { valid: false, errors: ["Unsupported legacy Ossie version 1.0"],
          warnings: [], migration: { source: "CONFIG_SEMANTIC_MODELS", legacy_version: "1.0",
            raw_definition_preserved: true, raw_definition: original } } }] };
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("semantic", "legacy-1");
    await screen.getByRole("tab", { name: "YAML", exact: true }).click();
    await expect.element(screen.getByText(/original imported definition/)).toBeVisible();
    await expect.element(screen.getByText(/Legacy format · read only/)).toBeVisible();
    await expect.element(screen.getByText("semantic_model:")).toBeVisible();
    await screen.getByRole("tab", { name: "Try and improve" }).click();
    await screen.getByRole("tab", { name: "Approved examples" }).click();
    await expect.element(screen.getByText("Old revenue?", { exact: true })).toBeVisible();
    await screen.getByRole("tab", { name: /^Versions/ }).click();
    await expect.element(screen.getByText(/Legacy format: add a supported Ossie 0.1.1 version/).first()).toBeVisible();
    expect(screen.getByRole("button", { name: "Check", exact: true }).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const editor = screen.getByRole("textbox", { name: "Edit legacy_sales.yaml" });
    await expect.element(editor).toBeVisible();
    expect((editor.element() as HTMLTextAreaElement).value).toContain("semantic_model:");
  });

  it("shows where each metric is used, previews it and restores an older version", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    const definition = (synonyms: string[]) => ({
      version: "0.1.1", name: "sales_analytics",
      datasets: [{ name: "orders", source: "default_catalog.sales_db.orders", primary_key: ["order_id"], fields: [
        { name: "region", expression: "region", datatype: "Text", kind: "dimension", synonyms: ["area"] },
        { name: "email", expression: "email", datatype: "Text", kind: "dimension" },
      ] }],
      metrics: [{ name: "net_revenue", label: "Net revenue", expression: "SUM(orders.amount)", format: "currency",
        certified: true, synonyms, default_time_dimension: "order_date" }],
    });
    const detail = { id: "sv1", name: "sales_analytics", database_name: "sales_db", owner_name: "ANALYST",
      active_version: 2, status: "ACTIVE", versions: [
        { version: 2, status: "ACTIVE", definition: definition(["revenue", "sales"]), validation: { valid: true, errors: [], warnings: [] },
          created_by: "sara", change_note: "Added net_revenue synonyms", activated_at: "2026-11-28T14:02:00Z" },
        { version: 1, status: "DEPRECATED", definition: definition([]), validation: { valid: true, errors: [], warnings: [] },
          created_by: "jon", activated_at: "2026-11-20T09:40:00Z" },
      ] };
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [detail];
      if (path === "/semantic-views/sv1") return detail;
      if (path === "/semantic-views/sv1/metric-usage") return { net_revenue: 41 };
      if (path === "/semantic-views/sv1/metrics/net_revenue/places") return { metric: "net_revenue", total: 41, places: [
        { kind: "dashboard", id: "d1", name: "Regional sales", owner: "sara", widgets: 4 },
        { kind: "sql_file", id: "f1", name: "margin_by_plan.sql", owner: "sara", widgets: null },
      ] };
      if (path === "/explorer/databases/sales_db/tables/orders/access") return { scope: "own", grants: [],
        rules: [{ name: "pii", kind: "mask", target: "email", roles: ["ANALYST"], except_roles: [], edited: null }] };
      return defaultGet?.(path);
    });
    mocks.post.mockImplementation(async (path: string) => path === "/semantic-views/sv1/query"
      ? { columns: ["region", "net_revenue"], rows: [["North America", 4810000], ["Africa", 400000]],
        sql: "SELECT region, SUM(amount) FROM orders", elapsed_ms: 400 } : {});
    const screen = await renderIntelligence("semantic", "sv1");
    await expect.element(screen.getByRole("row", { name: "net_revenue" }).getByText("41")).toBeVisible();
    const inspector = screen.getByRole("complementary", { name: "Metric net_revenue" });
    await expect.element(inspector.getByRole("textbox", { name: "Display name" })).toHaveValue("Net revenue");
    await expect.element(inspector.getByText("Currency · USD")).toBeVisible();
    await inspector.getByRole("tab", { name: "Preview" }).click();
    await expect.element(inspector.getByText("$4.81M")).toBeVisible();
    await expect.element(inspector.getByText("$0.40M")).toBeVisible();
    await expect.element(inspector.getByText(/2 rows · 400 ms/)).toBeVisible();
    expect(mocks.post).toHaveBeenCalledWith("/semantic-views/sv1/query", expect.objectContaining({
      metrics: ["net_revenue"], dimensions: ["region"], time: { range: "previous_quarter" }, version: 2 }), expect.anything());
    await inspector.getByRole("tab", { name: "Lineage" }).click();
    await expect.element(inspector.getByText("sales_db.orders")).toBeVisible();
    await expect.element(inspector.getByText("Dashboard · 4 widgets")).toBeVisible();
    await expect.element(inspector.getByText("SQL file · sara")).toBeVisible();
    await expect.element(inspector.getByText(/41 places in total\. You see the ones/)).toBeVisible();
    await screen.getByRole("tab", { name: /^Dimensions/ }).click();
    await expect.element(screen.getByRole("row", { name: /email/ }).getByText("Masked")).toBeVisible();
    await expect.element(screen.getByRole("row", { name: /region/ }).getByText("Everyone")).toBeVisible();
    await screen.getByRole("tab", { name: /^Versions/ }).click();
    const latest = screen.getByRole("row", { name: /^Version 2/ });
    await expect.element(latest.getByText("Added net_revenue synonyms")).toBeVisible();
    await expect.element(latest.getByText("+2 synonyms")).toBeVisible();
    await expect.element(latest.getByText("Current")).toBeVisible();
    await screen.getByRole("button", { name: "Author" }).click();
    await screen.getByRole("option", { name: /jon/ }).click();
    await expect.element(screen.getByRole("row", { name: /^Version 2/ })).not.toBeInTheDocument();
    await screen.getByRole("row", { name: /^Version 1/ }).getByRole("button", { name: "Restore" }).click();
    await screen.getByRole("button", { name: "Restore", exact: true }).last().click();
    await expect.poll(() => mocks.post.mock.calls.some(([path]) => path === "/semantic-views/sv1/versions/1/restore")).toBe(true);
    expect(mocks.post).toHaveBeenCalledWith("/semantic-views/sv1/versions/1/restore", { acknowledge_regressions: true });
  });

  it("lists each view with what it covers, its tables and how often it is queried", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    const view = (id: string, name: string, owner: string, version: number | null, queries: number) => ({
      id, name, owner_name: owner, database_name: "sales_db", active_version: version, status: version ? "ACTIVE" : "DRAFT",
      description: `${name} description`, table_count: 4, metric_count: 22, dimension_count: 18, queries_7d: queries,
      updated_at: "2026-12-01T00:00:00Z" });
    mocks.get.mockImplementation(async (path: string) => path === "/semantic-views"
      ? [view("sv1", "sales_analytics", "ANALYST", 3, 3410), view("sv2", "marketing_spend", "priya", null, 0)]
      : defaultGet?.(path));
    const screen = await renderIntelligence("semantic");
    const list = screen.getByRole("list", { name: "Your views" });
    await expect.element(list.getByText("sales_analytics description")).toBeVisible();
    // The chip and the figures show from the wide layout up; they are always in the row.
    await expect.element(list.getByText("4 in sales_db").first()).toBeInTheDocument();
    await expect.element(list.getByText("3,410")).toBeInTheDocument();
    await expect.element(screen.getByRole("radio", { name: /Drafts/ })).toHaveTextContent("1");
    await screen.getByRole("button", { name: "Owner" }).click();
    await screen.getByRole("option", { name: "priya" }).click();
    await expect.element(list.getByText("sales_analytics", { exact: true })).not.toBeInTheDocument();
    await expect.element(list.getByText("marketing_spend", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Clear the owner filter" }).click();
    await expect.element(list.getByText("sales_analytics", { exact: true })).toBeVisible();
  });

  it("explains the empty Semantic View catalog", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    let finishList: (views: unknown[]) => void = () => {};
    const pendingList = new Promise<unknown[]>((resolve) => { finishList = resolve; });
    mocks.get.mockImplementation(async (path: string) =>
      path === "/semantic-views" ? pendingList : defaultGet?.(path));
    const screen = await renderIntelligence("semantic");
    await expect.element(screen.getByText("Loading Semantic Views")).toBeVisible();
    finishList([]);
    await expect.element(screen.getByText(/No Semantic Views yet/)).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Build one field by field" })).toHaveAttribute("href", "/semantic-views/builder");
    // New view opens the four-step dialog (frame 14a) on its first step.
    await screen.getByRole("button", { name: "New view" }).click();
    await expect.element(screen.getByRole("dialog", { name: "New semantic view" })).toBeVisible();
    await expect.element(screen.getByText("Tables", { exact: true }).first()).toHaveAttribute("aria-current", "step");
    await expect.element(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("shows a retry action when View quality cannot load", async () => {
    const defaultGet = mocks.get.getMockImplementation();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/semantic-views") return [{ id: "sv1", name: "sales_360",
        database_name: "LAKESPACE_DEMO", active_version: 1, status: "ACTIVE" }];
      if (path === "/semantic-views/sv1") return { id: "sv1", name: "sales_360",
        active_version: 1, status: "ACTIVE", versions: [{ version: 1, status: "ACTIVE",
          definition: { datasets: [], metrics: [] }, validation: null }] };
      if (path === "/semantic-views/sv1/versions/1/quality") throw new Error("offline");
      return defaultGet?.(path);
    });
    const screen = await renderIntelligence("semantic", "sv1");
    await screen.getByRole("tab", { name: "Try and improve" }).click();
    await screen.getByRole("tab", { name: "Health check" }).click();
    await expect.element(screen.getByText("Could not load quality report")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });
});
