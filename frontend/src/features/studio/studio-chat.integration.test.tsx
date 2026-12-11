import { page, userEvent } from "vitest/browser";
import { StrictMode, useEffect, useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { Agent } from "@/features/agents/api";
import { signInNavigation } from "@/lib/api-client";
import { StudioChat } from "./studio-chat";
import { fileKeys } from "./files/api";
import { v2Sse } from "./runtime/v2-test-encoder";
import "@/styles/index.css";

/**
 * The Studio transcript driven end to end against a scripted SSE stream.
 *
 * The unit tests cover the reducer; this covers the wiring: a real send, the
 * rail opening and collapsing, the SQL disclosure, a question answered,
 * and the reconsider pass. Every assertion is a control that has to actually do
 * something, so a silent regression in the event plumbing fails here.
 */

const clients: QueryClient[] = [];
const unmockedRequests: string[] = [];
const originalFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = ((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, location.href).pathname.startsWith("/api/")) {
      const message = `Unmocked Studio request: ${url}\n${new Error().stack}`;
      unmockedRequests.push(message);
      return Promise.reject(new Error(message));
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  expect(unmockedRequests).toEqual([]);
});

function createTestClient(options?: ConstructorParameters<typeof QueryClient>[0]) {
  const client = new QueryClient(options);
  client.setQueryData(fileKeys.list, { files: [], total_bytes: 0 });
  clients.push(client);
  return client;
}

const AGENT: Agent = {
  agent_id: "a1",
  owner_name: "lakespace",
  database_name: "sales",
  schema_name: null,
  name: "Revenue Analyst",
  description: "Answers revenue questions",
  avatar: null,
  color: null,
  model_provider_id: null,
  model_name: "gpt-4o",
  instructions_response: "",
  instructions_orchestration: "",
  response_style: null,
  sample_questions: ["Top SKUs last quarter"],
  budget_seconds: 60,
  budget_tokens: null,
  tool_not_accessible: "",
  default_tools: [],
  default_skills: [],
  policy: "auto_read_only",
  semantic_model_id: null,
  semantic_model_ids: [],
  visibility: "private",
  created_at: "",
  updated_at: "",
};

const STREAM = v2Sse()([
  'event: plan\ndata: {"steps":[{"id":"understand","text":"Understand the request","status":"running"}]}\n\n',
  'event: thinking\ndata: {"phase":"plan","text":"Understanding the request and choosing a skill","status":"running"}\n\n',
  'event: thinking\ndata: {"phase":"skill","text":"Loaded skill: revenue-playbook","status":"done"}\n\n',
  'event: thinking\ndata: {"phase":"act","text":"Reading the SKU table and summing netto per product","status":"done"}\n\n',
  'event: tool_call\ndata: {"tool_call_id":"c1","tool_name":"query_execute","sql_preview":"SELECT sku_name, SUM(total_netto) FROM sales.sku GROUP BY 1","classification":"read_only","status":"running"}\n\n',
  'event: tool_status\ndata: {"tool_call_id":"c1","status":"done"}\n\n',
  'event: tool_detail\ndata: {"tool_call_id":"c1","text":"1 row returned"}\n\n',
  'event: table\ndata: {"title":"Revenue per SKU","columns":["sku_name","omzet"],"rows":[["D. COKLAT 12",3123022553684],["D. SUPER 12",2673196441282]]}\n\n',
  'event: chart\ndata: {"tool_call_id":"c1","chart_spec":"{\\"title\\":\\"Omzet per SKU\\",\\"mark\\":\\"bar\\"}"}\n\n',
  'event: citation\ndata: {"title":"Semantic model","source":"sales.sku"}\n\n',
  'event: text_delta\ndata: {"text":"Omzet tertinggi ada di **D. COKLAT 12**."}\n\n',
  'event: done\ndata: {"message_id":"m1","finish_reason":"stop"}\n\n',
].join(""));

// Studio agents act without asking; they still ask about intent.
const CONSENT_STREAM = v2Sse()([
  'event: thinking\ndata: {"phase":"plan","text":"Understanding the request","status":"running"}\n\n',
  'event: tool_call\ndata: {"tool_call_id":"c9","tool_name":"request_human_input","sql_preview":"","classification":"read_only","status":"running"}\n\n',
  'event: input_required\ndata: {"request_id":"c9","tool_call_id":"c9","expires_at":"2026-11-23T10:05:00+00:00","request":{"kind":"question","title":"Gross or net revenue?","choices":["Gross revenue","Net revenue"],"allow_free_text":true}}\n\n',
].join(""));

/**
 * A stored thread, shaped exactly as the backend now returns it: the trace on
 * the assistant message, including the result blocks. This is what a reload has
 * to rebuild the process view from.
 */
const PERSISTED_MESSAGES = [
  {
    message_id: "m-user",
    role: "user",
    content: "Omzet per SKU 3 bulan ke belakang",
    created_at: "2026-01-01T00:00:00",
    attachments: [
      { name: "report.pdf", media_type: "application/pdf", size_bytes: 640 },
      { name: "chart.png", media_type: "image/png", size_bytes: 128 },
    ],
    steps: [],
  },
  {
    message_id: "m-assistant",
    role: "assistant",
    content: "Omzet tertinggi ada di **D. COKLAT 12**.",
    created_at: "2026-01-01T00:00:01",
    total_tokens: 412,
    feedback: "like",
    model_name: "gpt-4o",
    steps: [
      { kind: "reasoning", phase: "plan", text: "Understanding the request" },
      { kind: "reasoning", phase: "skill", text: "Loading skill: revenue" },
      {
        kind: "tool",
        name: "query_execute",
        preview: "SELECT sku_name, SUM(total_netto) FROM sales.sku GROUP BY 1",
        arguments: {},
        status: "done",
      },
      {
        kind: "table",
        title: "Omzet per SKU",
        columns: ["sku_name", "omzet"],
        rows: [["D. COKLAT 12", 3123022553684]],
      },
      {
        kind: "chart",
        tool_call_id: "c1",
        chart_spec: '{"title":"Omzet per SKU","mark":"bar"}',
      },
      { kind: "citation", citations: [{ title: "Semantic model" }] },
      { kind: "answer" },
    ],
  },
];

function sseResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function pendingConsentResponse(signal: AbortSignal | null | undefined): Response {
  let stop: () => void;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(CONSENT_STREAM));
      // The server holds this stream open while waiting for the decision.
      stop = () => controller.close();
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    },
    cancel() {
      signal?.removeEventListener("abort", stop);
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function mockFetch(
  mode: "read_only" | "pending_action" = "read_only",
  extended = false,
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    // No Semantic View questions here, so the welcome falls back to the agent's own.
    if (url.includes("/search/suggested-questions"))
      return new Response(JSON.stringify({ questions: [] }), { headers: { "Content-Type": "application/json" } });
    if (url.includes("/studio/settings")) {
      return new Response(
        JSON.stringify({
          identity: {
            username: "lakespace",
            roles: [],
            active_role: "ACCOUNTADMIN",
            warehouses: [],
            active_warehouse: null,
          },
          preferences: {
            theme: "system",
            language: "en",
            preferred_name: null,
            role: null,
            warehouse: null,
            extended_thinking: extended,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/feedback")) {
      return new Response(String(init?.body), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/threads") && url.includes("/messages")) {
      return mode === "pending_action" ? pendingConsentResponse(init?.signal) : sseResponse(STREAM);
    }
    // GET one thread returns the thread plus its messages, each carrying the
    // trace the loop recorded.
    if (/\/threads\/t-past(?:\?|$)/.test(url)) {
      return new Response(
        JSON.stringify({
          thread: {
            thread_id: "t-past",
            title: "Omzet per SKU",
            workspace_file_id: null,
            agent_id: "a1",
            created_at: "",
            updated_at: "",
            message_count: 2,
          },
          messages: PERSISTED_MESSAGES,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/threads")) {
      return new Response(
        JSON.stringify({
          thread_id: "t1",
          title: "New chat",
          workspace_file_id: null,
          agent_id: "a1",
          created_at: "",
          updated_at: "",
          message_count: 0,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    return new Response(null, { status: 204 });
  });
}

function renderStudio(
  mode: "read_only" | "pending_action" = "read_only",
  extended = false,
  activeThreadId: string | null = null,
  sampleQuestions = AGENT.sample_questions,
) {
  const agent = { ...AGENT, sample_questions: sampleQuestions };
  mockFetch(mode, extended);
  const client = createTestClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    // StrictMode, matching the app: it double-invokes effects, which is the
    // re-run that exposed the stuck loading state. Testing outside it would
    // hide the bug.
    <StrictMode>
      <QueryClientProvider client={client}>
        <div className="flex h-svh">
          <StudioChat
            agent={agent}
            agents={[agent]}
            onSelectAgent={() => {}}
            currentRole="ACCOUNTADMIN"
            displayName="Dwicky"
            activeThreadId={activeThreadId}
            onThreadChange={() => {}}
          />
        </div>
      </QueryClientProvider>
    </StrictMode>,
  );
}

// A request a test leaves unmocked reaches the dev proxy and comes back 401;
// opening sign-in would navigate the test page away and lose the whole file.
beforeEach(async () => {
  vi.spyOn(signInNavigation, "open").mockImplementation(() => undefined);
  // These flows are the desktop chat; the phone welcome (M1) has its own frame checks.
  await page.viewport(1280, 900);
});

afterEach(async () => {
  await cleanup();
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  vi.restoreAllMocks();
  expect(unmockedRequests).toEqual([]);
});

it.each([false, true])("reconnects a direct run after reload and supports server stop: %s", async (cancel) => {
  const fetch = mockFetch();
  const fallback = fetch.getMockImplementation()!;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sse = v2Sse({ runId: "direct-run" });
  fetch.mockImplementation(async (input, init) => {
    const url = String(input);
    if (/\/threads\/t-past(?:\?|$)/.test(url))
      return Response.json({ thread: { thread_id: "t-past" }, messages: [PERSISTED_MESSAGES[0]] });
    if (url.endsWith("/active-run")) return Response.json({ run_id: "direct-run" });
    if (url.includes("/runs/direct-run/events")) return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        sse = v2Sse({ runId: "direct-run" });
        controller.enqueue(new TextEncoder().encode(sse(
          'event: thinking\ndata: {"phase":"act","text":"Resumed work","status":"running"}\n\n',
        )));
        if (!cancel) {
          controller.enqueue(new TextEncoder().encode(sse(
            'event: text_delta\ndata: {"text":"Recovered answer."}\n\n'
            + 'event: done\ndata: {"message_id":"recovered","finish_reason":"stop"}\n\n',
          )));
          controller.close();
        }
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
    if (url.endsWith("/runs/direct-run/cancel")) {
      stream?.enqueue(new TextEncoder().encode(sse(
        'event: done\ndata: {"message_id":"stopped","finish_reason":"cancelled"}\n\n',
      )));
      stream?.close();
      return Response.json({ cancelling: true });
    }
    return fallback(input, init);
  });
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(<StrictMode><QueryClientProvider client={client}>
    <StudioChat agent={AGENT} agents={[AGENT]} onSelectAgent={() => {}}
      currentRole="ACCOUNTADMIN" activeThreadId="t-past" onThreadChange={() => {}} />
  </QueryClientProvider></StrictMode>);
  if (cancel) {
    await expect.element(screen.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Stop", exact: true }).click();
    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/runs/direct-run/cancel"))).toBe(true));
  } else {
    await expect.element(screen.getByText("Recovered answer.")).toBeVisible();
  }
  expect(fetch.mock.calls.filter(([url, init]) =>
    String(url).endsWith("/messages") && init?.method === "POST")).toHaveLength(0);
});

it("remembers Stop before acceptance and cancels the accepted server run", async () => {
  const fetch = mockFetch();
  const fallback = fetch.getMockImplementation()!;
  let accept: ((value: Response) => void) | undefined;
  let responseStream: ReadableStreamDefaultController<Uint8Array> | undefined;
  fetch.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/messages") && init?.method === "POST") {
      init.signal?.addEventListener("abort", () =>
        responseStream?.error(new DOMException("Aborted", "AbortError")));
      return new Promise<Response>((resolve) => { accept = resolve; });
    }
    if (url.endsWith("/runs/pending-run/cancel")) {
      return Response.json({ status: "cancelled" });
    }
    return fallback(input, init);
  });
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(<QueryClientProvider client={client}>
    <StudioChat agent={AGENT} agents={[AGENT]} onSelectAgent={() => {}}
      currentRole="ACCOUNTADMIN" activeThreadId={null} onThreadChange={() => {}} />
  </QueryClientProvider>);
  await screen.getByRole("textbox", { name: "Message Astro" }).fill("Make a calculator");
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
  await screen.getByRole("button", { name: "Stop", exact: true }).click();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/cancel"))).toBe(false);
  accept!(new Response(new ReadableStream({
    start(controller) { responseStream = controller; },
  }), { headers: { "Content-Type": "text/event-stream", "X-LakeSpace-Run-ID": "pending-run" } }));
  await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/agents/a1/threads/t1/runs/pending-run/cancel"))).toHaveLength(1));
});

it("keeps a direct provider-format failure visible after reload without resubmitting", async () => {
  const fetch = mockFetch();
  const fallback = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (input, init) => {
    if (/\/threads\/t-past(?:\?|$)/.test(String(input)))
      return Response.json({ thread: { thread_id: "t-past" }, messages: [
        PERSISTED_MESSAGES[0],
        { ...PERSISTED_MESSAGES[1], content: "", steps: [
          { kind: "turn_outcome", finish_reason: "unexpected_tool_call" },
        ] },
      ] });
    return fallback(input, init);
  });
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(<QueryClientProvider client={client}>
    <StudioChat agent={AGENT} agents={[AGENT]} onSelectAgent={() => {}}
      currentRole="ACCOUNTADMIN" activeThreadId="t-past" onThreadChange={() => {}} />
  </QueryClientProvider>);
  await expect.element(screen.getByText(
    "The run did not finish. Review its activity before retrying.",
  )).toBeVisible();
  // The reopened question had files that were not kept, so it cannot be re-sent as it was.
  expect(screen.getByRole("button", { name: "Retry", exact: true }).query()).toBeNull();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});

it("shows a storage interruption beside the partial answer and removes consent", async () => {
  const screen = await renderStudio("pending_action");
  const fetch = vi.mocked(globalThis.fetch);
  const fallback = fetch.getMockImplementation()!;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const sse = v2Sse();
  fetch.mockImplementation(async (input, init) => {
    if (String(input).endsWith("/messages") && init?.method === "POST") {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          controller.enqueue(new TextEncoder().encode(sse(
            'event: text_delta\ndata: {"text":"Partial answer from the agent."}\n\n'
            + 'event: tool_call\ndata: {"tool_call_id":"act","tool_name":"request_human_input","sql_preview":"","classification":"read_only","status":"running"}\n\n'
            + 'event: input_required\ndata: {"request_id":"act","tool_call_id":"act","expires_at":"2026-11-23T10:05:00+00:00","request":{"kind":"question","title":"Gross or net revenue?","choices":["Gross revenue","Net revenue"],"allow_free_text":true}}\n\n',
          )));
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return fallback(input, init);
  });
  await screen.getByRole("textbox", { name: "Message Astro" }).fill("Read the synthetic result");
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Net revenue" })).toBeVisible();
  stream!.enqueue(new TextEncoder().encode(sse(
    'event: error\ndata: {"code":"run_persistence_unavailable","message":"The run stopped because its progress could not be saved."}\n\n'
    + 'event: done\ndata: {"message_id":"","finish_reason":"interrupted"}\n\n',
  )));
  stream!.close();
  await expect.element(screen.getByText("Partial answer from the agent.")).toBeVisible();
  await expect.element(screen.getByText("The run stopped because its progress could not be saved.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Net revenue" })).not.toBeInTheDocument();
  // The question the run was waiting on stays in place, closed.
  await expect.element(screen.getByText("Stopped before you answered")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop", exact: true })).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([url]) => String(url).includes("/inputs/"))).toHaveLength(0);
});

it("preserves the draft when the user switches agents", async () => {
  mockFetch("read_only", false);
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const other = { ...AGENT, agent_id: "a2", name: "Field Ops" };
  const choices = [AGENT, other];
  function PickerHarness() {
    const [agent, setAgent] = useState(AGENT);
    return <QueryClientProvider client={client}>
      <StudioChat agent={agent} agents={choices}
        onSelectAgent={(id) => setAgent(choices.find((item) => item.agent_id === id)!)}
        currentRole="ACCOUNTADMIN" activeThreadId={null} onThreadChange={() => {}} />
    </QueryClientProvider>;
  }
  const screen = await render(<PickerHarness />);
  const draft = screen.getByRole("textbox", { name: "Message Astro" });
  await userEvent.fill(draft, "Keep this draft");
  await screen.getByRole("button", { name: "Revenue Analyst" }).click();
  await page.getByRole("menuitem", { name: "Field Ops" }).click();
  await expect.element(screen.getByRole("button", { name: "Field Ops" })).toBeVisible();
  await expect.element(draft).toHaveValue("Keep this draft");
  await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  // The picker lists only real agents.
  await screen.getByRole("button", { name: "Field Ops" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Revenue Analyst" })).toBeVisible();
  expect(page.getByRole("menuitem").elements()).toHaveLength(2);
});

it("remembers the agent a message was sent with", async () => {
  window.localStorage.removeItem("lakespace.studio.lastAgent");
  const screen = await renderStudio();
  await userEvent.fill(screen.getByRole("textbox", { name: "Message Astro" }), "Top SKUs");
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  await expect.element(screen.getByText("Omzet tertinggi ada di", { exact: false })).toBeVisible();
  expect(window.localStorage.getItem("lakespace.studio.lastAgent")).toBe("a1");
});

it("explains that Studio needs an agent when the user has none", async () => {
  mockFetch();
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <StudioChat agent={null} agents={[]} noAgents onSelectAgent={() => {}}
          currentRole="ACCOUNTADMIN" activeThreadId={null} onThreadChange={() => {}} />
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/agents" })]),
    history: createMemoryHistory({ initialEntries: ["/studio"] }),
  });
  const screen = await render(<RouterProvider router={router} />);
  await expect.element(screen.getByRole("heading", { name: "You have no agent yet" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Go to Agents" })).toHaveAttribute("href", "/agents");
  await expect.element(screen.getByRole("textbox", { name: "Message Astro" })).toBeDisabled();
});

it("welcomes by first name, notes a role switch and mixes artifacts into Continue (L1)", async () => {
  // "edited 1 h ago" is today's label only after 01:00, so the clock reads midday;
  // timers stay real for the matchers' polling.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0));
  onTestFinished(() => { vi.useRealTimers(); });
  window.localStorage.setItem("lakespace.studio.last-role", "PUBLIC");
  const fetch = mockFetch();
  const fallback = fetch.getMockImplementation()!;
  const hour = 3_600_000;
  fetch.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/search/suggested-questions"))
      return Response.json({ questions: [
        { question: "Compare same-store sales across Java cities", view: "sales_semantic", metric: "stores" },
      ] });
    if (url.endsWith("/studio/artifacts"))
      return Response.json({ artifacts: [{
        artifact_id: "art-1", kind: "slides", title: "Q4 revenue deck", subtitle: null,
        owner: { principal: "lakespace", display_name: "LakeSpace" }, revision: 1,
        updated_at: new Date(Date.now() - hour).toISOString(),
        updated_by: { type: "person", person: { principal: "lakespace", display_name: "LakeSpace" } },
        thread_id: null, access: "owner", pending_changes: 0, shared_with: [], general: "restricted", thumbnail: {},
      }] });
    return fallback(input, init);
  });
  const older = { thread_id: "t-old", title: "Churn drivers for Gold members", workspace_file_id: null,
    agent_id: "a1", created_at: "", updated_at: new Date(Date.now() - 50 * hour).toISOString(), message_count: 2 };
  const client = createTestClient({ defaultOptions: { queries: { retry: false } } });
  const opened: string[] = [];
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <div className="flex h-svh">
          <StudioChat agent={AGENT} agents={[AGENT]} onSelectAgent={() => {}} currentRole="ANALYST"
            displayName="Dwicky F." activeThreadId={null} onThreadChange={() => {}}
            recentChats={[older]} onOpenThread={(id) => opened.push(id)} />
        </div>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/studio"] }) });
  const screen = await render(<RouterProvider router={router} />);

  await expect.element(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/, Dwicky$/);
  const notice = screen.getByRole("status").filter({ hasText: "You switched to ANALYST" });
  await expect.element(notice).toHaveTextContent("Answers and suggestions now use the data ANALYST can see.");
  // The notice stays until it is dismissed or a question is asked in the new role.
  expect(window.localStorage.getItem("lakespace.studio.last-role")).toBe("PUBLIC");

  await expect.element(screen.getByRole("button", { name: /Compare same-store sales/ })).toHaveTextContent("sales_semantic · stores");
  const cards = screen.getByRole("region", { name: "Continue where you left off" }).getByRole("button");
  await expect.element(cards.first()).toHaveTextContent("Q4 revenue deck");
  await expect.element(cards.first()).toHaveTextContent("Slides · edited 1 h ago");
  await expect.element(cards.nth(1)).toHaveTextContent("Churn drivers for Gold members");
  await cards.nth(1).click();
  expect(opened).toEqual(["t-old"]);

  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect.element(screen.getByText("You switched to ANALYST", { exact: false })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("lakespace.studio.last-role")).toBe("ANALYST");
  window.localStorage.removeItem("lakespace.studio.last-role");
});

it("sends once when Enter is pressed twice", async () => {
  const screen = await renderStudio();
  await userEvent.fill(screen.getByRole("textbox", { name: "Message Astro" }), "Review results");
  await userEvent.keyboard("{Enter}{Enter}");
  await expect.element(screen.getByText("Omzet tertinggi ada di", { exact: false })).toBeVisible();
  const sent = vi.mocked(globalThis.fetch).mock.calls.filter(([input, init]) =>
    String(input).endsWith("/messages") && init?.method === "POST",
  );
  expect(sent).toHaveLength(1);
});

/**
 * The refresh path: no thread is selected at first render, then one arrives.
 *
 * `StudioApp` supplies the thread after the history loads, so the chat has to
 * handle a selection that appears after mount, not only one present at mount.
 */
function renderStudioWithLateThread() {
  mockFetch("read_only", false);
  const client = createTestClient({
    defaultOptions: { queries: { retry: false } },
  });

  function Harness() {
    const [id, setId] = useState<string | null>(null);
    useEffect(() => {
      const timer = setTimeout(() => setId("t-past"), 50);
      return () => clearTimeout(timer);
    }, []);
    return (
      <StudioChat
        agent={AGENT}
        agents={[AGENT]}
        onSelectAgent={() => {}}
        currentRole="ACCOUNTADMIN"
        activeThreadId={id}
        onThreadChange={() => {}}
      />
    );
  }

  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <div className="flex h-svh">
          <Harness />
        </div>
      </QueryClientProvider>
    </StrictMode>,
  );
}

/**
 * Reproduces the router race behind New chat. The chat reset is synchronous,
 * while the search param can still expose the previous thread for one or more
 * renders. That stale prop must not reopen the conversation we just left.
 */
function renderStudioWithStaleThreadAfterNewChat() {
  mockFetch("read_only", false);
  const client = createTestClient({
    defaultOptions: { queries: { retry: false } },
  });

  function Harness() {
    const [threadId, setThreadId] = useState<string | null>("t-past");
    const [newChatNonce, setNewChatNonce] = useState(0);
    return (
      <>
        <button
          type="button"
          onClick={() => setNewChatNonce((value) => value + 1)}
        >
          Start fresh
        </button>
        <StudioChat
          agent={AGENT}
          agents={[AGENT]}
          onSelectAgent={() => {}}
          currentRole="ACCOUNTADMIN"
          activeThreadId={threadId}
          onThreadChange={setThreadId}
          newChatNonce={newChatNonce}
        />
      </>
    );
  }

  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <div className="flex h-svh">
          <Harness />
        </div>
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe("studio transcript click-through", () => {
  it("attaches a text file, removes it, then sends the selected file to the agent", async () => {
    await renderStudio();
    const chooser = page.getByLabelText("Choose files");
    const first = new File(["discard me"], "draft.txt", { type: "text/plain" });
    await userEvent.upload(chooser, first);
    await expect.element(page.getByRole("button", { name: "Remove draft.txt" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Remove draft.txt" }));
    await expect.element(page.getByText("draft.txt")).not.toBeInTheDocument();

    const selected = new File(["The answer is 42."], "facts.txt", { type: "text/plain" });
    await userEvent.upload(chooser, selected);
    await userEvent.fill(page.getByRole("textbox", { name: "Message Astro" }), "Read the attachment");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    await expect.element(page.getByText("facts.txt")).toBeVisible();
    await expect.element(page.getByText(/Omzet tertinggi/)).toBeVisible();
    const messageCall = vi.mocked(globalThis.fetch).mock.calls.find(([url]) =>
      String(url).includes("/threads/") && String(url).endsWith("/messages"),
    );
    expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({
      content: "Read the attachment",
      attachments: [{ name: "facts.txt", content: "The answer is 42." }],
    });
    expect(String(messageCall?.[1]?.body)).not.toContain("discard me");
  });

  it("retries a failed turn with the same text and files as a new turn", async () => {
    await renderStudio();
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let posts = 0;
    fetch.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/messages") && init?.method === "POST") {
        posts += 1;
        if (posts === 1)
          return Response.json({ detail: "The model provider is unavailable." }, { status: 503 });
      }
      return fallback(input, init);
    });
    await userEvent.upload(
      page.getByLabelText("Choose files"),
      new File(["The answer is 42."], "facts.txt", { type: "text/plain" }),
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Message Astro" }), "Read the attachment");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    await expect.element(page.getByText("The model provider is unavailable.")).toBeVisible();
    // The unsent draft returns to the composer; Retry does not take it.
    await expect.element(page.getByRole("textbox", { name: "Message Astro" })).toHaveValue("Read the attachment");

    await userEvent.click(page.getByRole("button", { name: "Retry", exact: true }));
    await expect.element(page.getByText(/Omzet tertinggi/)).toBeVisible();
    const bodies = fetch.mock.calls
      .filter(([url, init]) => String(url).endsWith("/messages") && init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({
      content: "Read the attachment",
      attachments: [{ name: "facts.txt", content: "The answer is 42." }],
    });
    // Both turns stay in the transcript; only the latest failed turn offers Retry.
    await expect.element(page.getByText("The model provider is unavailable.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry", exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message Astro" })).toHaveValue("Read the attachment");
  });

  it("retries a stopped turn", async () => {
    await renderStudio();
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let posts = 0;
    fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/messages") && init?.method === "POST") {
        posts += 1;
        if (posts === 1)
          return sseResponse(v2Sse()(
            'event: thinking\ndata: {"phase":"plan","text":"Planning","status":"running"}\n\n'
            + 'event: done\ndata: {"message_id":"stopped","finish_reason":"cancelled"}\n\n',
          ));
      }
      return fallback(input, init);
    });
    await userEvent.fill(page.getByRole("textbox", { name: "Message Astro" }), "Top SKUs");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    await expect.element(page.getByText("Stopped before the answer finished.")).toBeVisible();
    // L9: a stopped answer offers Continue, which asks the same question again.
    await userEvent.click(page.getByRole("button", { name: "Continue", exact: true }));
    await expect.element(page.getByText(/Omzet tertinggi/)).toBeVisible();
    const bodies = fetch.mock.calls
      .filter(([url, init]) => String(url).endsWith("/messages") && init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies.map((body) => body.content)).toEqual(["Top SKUs", "Top SKUs"]);
  });

  it("allows a file to be sent without typed text", async () => {
    await renderStudio();
    await userEvent.upload(
      page.getByLabelText("Choose files"),
      new File(["The answer is 42."], "facts.txt", { type: "text/plain" }),
    );
    await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    const messageCall = vi.mocked(globalThis.fetch).mock.calls.find(([url]) =>
      String(url).includes("/threads/") && String(url).endsWith("/messages"),
    );
    expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({
      content: "",
      attachments: [{ name: "facts.txt", content: "The answer is 42." }],
    });
  });

  it("attaches PDF and image files and sends their media types to the agent", async () => {
    await renderStudio();
    const pdf = new File(["%PDF-1.4\n"], "facts.pdf", { type: "application/pdf" });
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    const pngBytes = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
    const image = new File([pngBytes], "photo.png", { type: "image/png" });
    await userEvent.upload(page.getByLabelText("Choose files"), [pdf, image]);
    await expect.element(page.getByRole("button", { name: "Remove facts.pdf" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Remove photo.png" })).toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Message Astro" }), "Read both files");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    const messageCall = vi.mocked(globalThis.fetch).mock.calls.find(([url]) =>
      String(url).includes("/threads/") && String(url).endsWith("/messages"),
    );
    expect(JSON.parse(String(messageCall?.[1]?.body))).toMatchObject({
      content: "Read both files",
      attachments: [
        { name: "facts.pdf", media_type: "application/pdf", content: btoa("%PDF-1.4\n") },
        { name: "photo.png", media_type: "image/png", content: pngBase64 },
      ],
    });
    await expect.element(page.getByText("facts.pdf")).toBeVisible();
    await expect.element(page.getByText("photo.png")).toBeVisible();
  });

  it("authors a skill from the slash command and saves only after review", async () => {
    const draft =
      "---\nname: weekly-review\ndescription: Review weekly reports\n---\nAsk for the report. Summarize changes.";
    const fetchMock = mockFetch();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/messages"))
        return sseResponse(v2Sse()(
          `event: text_delta\ndata: ${JSON.stringify({ text: "```skill\n" + draft + "\n```" })}\n\n` +
            'event: done\ndata: {"message_id":"draft1","finish_reason":"stop"}\n\n',
        ));
      if (url.endsWith("/studio/skills"))
        return new Response(
          JSON.stringify({ skill_id: "s1", name: "weekly-review" }),
          { headers: { "Content-Type": "application/json" } },
        );
      return fallback(input, init);
    });
    await render(
      <QueryClientProvider
        client={
          createTestClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <StudioChat
          agent={AGENT}
          agents={[AGENT]}
          onSelectAgent={() => {}}
          currentRole={null}
          activeThreadId={null}
          onThreadChange={() => {}}
        />
      </QueryClientProvider>,
    );
    await userEvent.fill(
      page.getByRole("textbox", { name: "Message Astro" }),
      "/create",
    );
    await userEvent.click(
      page.getByRole("option", { name: /^\/create-skill-with-chat/ }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Message Astro" }))
      .toHaveValue("/create-skill-with-chat ");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Message Astro" }),
      "/create-skill-with-chat Summarize weekly reports",
    );
    await userEvent.click(
      page.getByRole("button", { name: "Send", exact: true }),
    );
    await expect
      .element(page.getByRole("button", { name: "Review and save skill" }))
      .toBeVisible();
    expect(
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/studio/skills"),
      ),
    ).toBe(false);
    await userEvent.click(
      page.getByRole("button", { name: "Review and save skill" }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "SKILL.md" }))
      .toHaveValue(draft);
    await userEvent.click(
      page.getByRole("button", { name: "Save skill", exact: true }),
    );
    await expect
      .poll(() =>
        fetchMock.mock.calls.some(([input]) =>
          String(input).endsWith("/studio/skills"),
        ),
      )
      .toBe(true);
    const saveCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/studio/skills"),
    );
    expect(JSON.parse(String(saveCall?.[1]?.body))).toEqual({
      document: draft,
    });
  });

  it("preserves the create-with-chat prefill through initial effects", async () => {
    mockFetch();
    await render(
      <QueryClientProvider client={createTestClient()}>
        <StudioChat
          agent={AGENT}
          agents={[AGENT]}
          onSelectAgent={() => {}}
          currentRole={null}
          activeThreadId={null}
          onThreadChange={() => {}}
          initialPrompt="/create-skill-with-chat "
        />
      </QueryClientProvider>,
    );
    await expect
      .element(page.getByRole("textbox", { name: "Message Astro" }))
      .toHaveValue("/create-skill-with-chat ");
    await expect
      .element(page.getByRole("heading", { name: "Create a skill with Astro" }))
      .toBeVisible();
  });

  it("shows the personalized LakeSpace welcome without a chat header", async () => {
    await renderStudio();

    await expect
      .element(
        page.getByRole("heading", {
          name: /Good (morning|afternoon|evening), Dwicky/,
        }),
      )
      .toBeVisible();
    await expect
      .element(page.getByText("What would you like to work on?"))
      .toBeVisible();
    await expect
      .element(page.getByText("LakeStudio", { exact: true }))
      .not.toBeInTheDocument();
  });

  it("puts the composer under the greeting, then pins it to the bottom after the first send", async () => {
    await renderStudio();
    const greetingLocator = page.getByRole("heading", {
      name: /Good (morning|afternoon|evening), Dwicky/,
    });
    await expect.element(greetingLocator).toBeVisible();
    const greeting = greetingLocator.element();
    const welcomeComposer = page.getByTestId("studio-composer").element();
    const suggestion = page.getByRole("button", { name: "Top SKUs last quarter" }).element();

    // Frame L1: greeting, then the composer, then the suggested questions.
    expect(greeting.getBoundingClientRect().bottom).toBeLessThan(
      welcomeComposer.getBoundingClientRect().top,
    );
    expect(suggestion.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      welcomeComposer.getBoundingClientRect().bottom,
    );
    expect(welcomeComposer.getBoundingClientRect().top).toBeLessThan(window.innerHeight / 2);

    await userEvent.fill(
      page.getByRole("textbox", { name: "Message Astro" }),
      "Top SKUs",
    );
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();

    const composer = page.getByTestId("studio-composer").element();
    await Promise.all(composer.getAnimations().map((animation) => animation.finished));
    expect(composer.getBoundingClientRect().top).toBeGreaterThan(window.innerHeight / 2);
    expect(composer.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
    await expect.element(page.getByRole("textbox", { name: "Message Astro" })).toHaveValue("");
    await expect
      .element(page.getByRole("button", { name: "Top SKUs last quarter" }))
      .not.toBeInTheDocument();
  });

  it("clears the composer and shows progress while a new thread is still being created", async () => {
    await renderStudio();
    const fetchMock = vi.mocked(globalThis.fetch);
    const respond = fetchMock.getMockImplementation();
    if (!respond) throw new Error("Fetch mock is unavailable");
    let releaseCreate: () => void = () => {};
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/threads") && init?.method === "POST") await createGate;
      return respond(input, init);
    });

    const textbox = page.getByRole("textbox", { name: "Message Astro" });
    await expect.element(textbox).toBeVisible();
    await userEvent.fill(textbox, "Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();

    await expect.element(textbox).toHaveValue("");
    // L4: a live run shows its Thinking block at once, before the
    // conversation exists.
    await expect.element(page.getByTestId("run-thought")).toHaveTextContent(/Thinking/);
    await expect.element(page.getByTestId("agent-run-meta")).toHaveTextContent(/Working/);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/messages"))).toBe(false);

    releaseCreate();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();
  });

  it("restores the draft if a new conversation cannot be created", async () => {
    await renderStudio();
    const fetchMock = vi.mocked(globalThis.fetch);
    const respond = fetchMock.getMockImplementation();
    if (!respond) throw new Error("Fetch mock is unavailable");
    let rejectCreate: (reason: Error) => void = () => {};
    const createGate = new Promise<void>((_, reject) => { rejectCreate = reject; });
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/threads") && init?.method === "POST") await createGate;
      return respond(input, init);
    });

    const textbox = page.getByRole("textbox", { name: "Message Astro" });
    await expect.element(textbox).toBeVisible();
    await userEvent.fill(textbox, "Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(textbox).toHaveValue("");

    rejectCreate(new Error("Conversation unavailable"));
    await expect.element(textbox).toHaveValue("Top SKUs");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Conversation unavailable");
  });

  it("keeps a long question list compact and makes every question available", async () => {
    const questions = Array.from({ length: 8 }, (_, index) => `Question ${index + 1} about sales performance`);
    await renderStudio("read_only", false, null, questions);

    await expect.element(page.getByRole("textbox", { name: "Message Astro" })).toBeVisible();
    const composer = page.getByTestId("studio-composer").element();
    const composerRect = composer.getBoundingClientRect();
    expect(composerRect.top).toBeGreaterThan(0);
    expect(composerRect.bottom).toBeLessThanOrEqual(window.innerHeight);
    // Four questions show as cards; the rest are one click away.
    await expect.element(page.getByRole("button", { name: questions[3] })).toBeVisible();
    await expect.element(page.getByRole("button", { name: questions[4] })).not.toBeInTheDocument();

    await page.getByRole("button", { name: "See all (8)" }).click();
    await expect.element(page.getByRole("button", { name: questions[7] })).toBeVisible();
    await page.getByRole("button", { name: questions[7] }).click();
    await expect.element(page.getByText(questions[7])).toBeVisible();
  });

  it("uses a white composer and a bordered agent pill", async () => {
    await renderStudio();
    await expect
      .element(page.getByPlaceholder("Ask a question about your data"))
      .toBeVisible();

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="Ask a question about your data"]',
    );
    const box = textarea?.closest<HTMLElement>(".rounded-3xl");
    expect(box?.classList.contains("bg-surface")).toBe(true);
    expect(box?.classList.contains("border-input")).toBe(true);

    const agentButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.includes("Revenue Analyst"),
    );
    expect(agentButton?.classList.contains("border")).toBe(true);
    expect(agentButton?.querySelector(".lucide-workflow")).toBeNull();
  });

  it("renders the process rail and the answer, and opens a step", async () => {
    await renderStudio();
    await page
      .getByPlaceholder("Ask a question about your data")
      .fill("Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();

    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();
    await expect
      .element(page.getByRole("cell", { name: "D. COKLAT" }))
      .toBeVisible();

    // The answer stays readable; recorded work is available on request.
    const rail = page.getByTestId("process-rail-toggle");
    await expect.element(rail).toBeVisible();
    await expect.element(rail).toHaveAttribute("data-state", "closed");
    // L5: the settled run folds its calls into one line that names them, and
    // its reasoning (here, the skill it loaded) into "Thought".
    await expect.element(rail).toHaveTextContent(/Ran 1 query/);
    await page.getByTestId("run-thought").getByRole("button").click();
    await expect
      .element(page.getByText("Loaded skill: revenue-playbook"))
      .toBeVisible();
    await rail.click();
    await expect.element(rail).toHaveAttribute("data-state", "open");
    const steps = page.getByRole("list", { name: "Run steps" });

    // The statement is behind the step, not behind a second control: opening
    // the step is the reader saying "show me what this did". The disclosure
    // shows the formatted statement, so the marker is a clause fragment that
    // formatting keeps on one line.
    await expect
      .element(page.getByText(/SUM\(total_netto\)/))
      .not.toBeInTheDocument();
    await steps.getByRole("button", { name: /Query data/ }).click();
    await expect.element(page.getByText(/SUM\(total_netto\)/)).toBeVisible();

    // The turn has settled: the tool row and its statement are present, and no
    // step is still spinning. A leftover spinner was the visible symptom of a
    // phase the loop never closed.
    await expect.element(steps.getByText("Query data")).toBeVisible();
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(0);

    // Collapsing the rail hides the work without removing the answer.
    await rail.click();
    await expect.element(rail).toHaveAttribute("data-state", "closed");
    await expect
      .element(page.getByRole("list", { name: "Run steps" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();

    const filter = page.getByRole("textbox", { name: "Filter rows" });
    await filter.fill("SUPER");
    await expect.element(page.getByText("D. SUPER 12")).toBeVisible();

    const csv = page.getByRole("button", { name: "Download results as CSV" });
    expect(csv).toBeTruthy();

    // The chart card header reads the title from the spec, so it is never blank
    // and never a duplicate of a title printed inside the chart itself.
    await expect.element(page.getByText("Omzet per SKU")).toBeVisible();
  });

  it("asks a question inline and sends the answer to the run", async () => {
    await renderStudio("pending_action");
    await page
      .getByPlaceholder("Ask a question about your data")
      .fill("Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();

    const net = page.getByRole("button", { name: "Net revenue" });
    await expect.element(net).toBeVisible();
    await net.click();

    // The card waits for the run to confirm; the answer went to this run.
    await expect.element(page.getByText("Sending your answer…")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    await expect.element(page.getByText("The agent run ended before completion")).not.toBeInTheDocument();
    const answers = vi.mocked(globalThis.fetch).mock.calls.filter(([url]) =>
      String(url).endsWith("/threads/t1/runs/run-1/inputs/c9"),
    );
    expect(answers).toHaveLength(1);
    expect(JSON.parse(String(answers[0][1]?.body))).toEqual({ action: "answer", answer: { text: "Net revenue" } });
  });

  it("keeps the composer controls keyboard reachable", async () => {
    await renderStudio();
    const textarea = page.getByPlaceholder("Ask a question about your data");
    await textarea.click();
    await userEvent.keyboard("top skus{Enter}");
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();
  });

  it("opens a step to show what it did", async () => {
    await renderStudio();
    await page
      .getByPlaceholder("Ask a question about your data")
      .fill("Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();
    // The live rail folds once the turn settles; open it from there.
    await expect.element(page.getByTestId("process-rail-toggle")).toHaveAttribute("data-state", "closed");
    await page.getByTestId("process-rail-toggle").click();

    // The tool step's detail is what the tool returned, and it is only shown
    // once the step is opened.
    const steps = page.getByRole("list", { name: "Run steps" });
    const toolStep = steps.getByRole("button", { name: /Query data/ });
    await expect.element(toolStep).toBeVisible();
    await expect
      .element(page.getByText("1 row returned"))
      .not.toBeInTheDocument();
    await toolStep.click();
    await expect.element(page.getByText("1 row returned")).toBeVisible();

    // A short factual step has no duplicate disclosure: the plan is a line
    // of the reasoning, not a control of its own.
    await expect
      .element(page.getByRole("button", { name: /Understanding the request and choosing a skill/ }))
      .not.toBeInTheDocument();
  });

  it("offers a reconsider pass that streams as a labelled continuation", async () => {
    await renderStudio("read_only", true);
    await page
      .getByPlaceholder("Ask a question about your data")
      .fill("Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();

    const reconsider = page.getByRole("button", {
      name: "Reconsider this answer",
    });
    await expect.element(reconsider).toBeVisible();
    await reconsider.click();

    await expect
      .element(page.getByText("Reconsidering the previous answer"))
      .toBeVisible();
  });

  it.each([true, false])("stops a reconsider pass through its server run (server closes: %s)", async (serverCloses) => {
    await renderStudio("read_only", true);
    await page.getByPlaceholder("Ask a question about your data").fill("Top SKUs");
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();

    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let aborted = false;
    const encode = v2Sse({ runId: "deepen-run" });
    fetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/messages") && init?.method === "POST") {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          stream?.error(new DOMException("Aborted", "AbortError"));
        });
        return new Response(new ReadableStream({
          start(controller) {
            stream = controller;
            controller.enqueue(new TextEncoder().encode(encode(
              'event: thinking\ndata: {"phase":"plan","text":"Reconsidering","status":"running"}\n\n',
            )));
          },
        }), { headers: { "Content-Type": "text/event-stream", "X-LakeSpace-Run-ID": "deepen-run" } });
      }
      if (url.endsWith("/runs/deepen-run/cancel")) {
        if (serverCloses) {
          stream?.enqueue(new TextEncoder().encode(encode(
            'event: done\ndata: {"message_id":"","finish_reason":"cancelled"}\n\n',
          )));
          stream?.close();
        }
        return Response.json({ cancelling: true });
      }
      return fallback(input, init);
    });

    await page.getByRole("button", { name: "Reconsider this answer" }).click();
    await expect.element(page.getByText("Reconsidering the previous answer")).toBeVisible();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) =>
      String(url).endsWith("/agents/a1/threads/t1/runs/deepen-run/cancel"))).toHaveLength(1));
    // Without the server's closing frame, the browser stops listening after the grace period.
    await expect.element(page.getByText("Stopped before the answer finished."), { timeout: 6000 }).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Stop", exact: true })).not.toBeInTheDocument();
    expect(aborted).toBe(!serverCloses);
  });

  it("rebuilds the process and the data when a stored thread is opened", async () => {
    await renderStudio("read_only", false, "t-past");

    await expect.element(page.getByText("report.pdf")).toBeVisible();
    await expect.element(page.getByText("chart.png")).toBeVisible();

    // The answer comes back.
    await expect
      .element(page.getByText(/Omzet tertinggi ada di/))
      .toBeVisible();

    // So does the process that produced it: the reasoning rows, the tool row
    // with its SQL, the grid, and the chart.
    // The live rail folds once the turn settles; open it from there.
    await expect.element(page.getByTestId("process-rail-toggle")).toHaveAttribute("data-state", "closed");
    await page.getByTestId("process-rail-toggle").click();
    const steps = page.getByRole("list", { name: "Run steps" });
    await steps.getByRole("button", { name: /Query data/ }).click();
    await expect.element(page.getByText(/SUM\(total_netto\)/)).toBeVisible();
    // The recorded reasoning comes back folded; opening it shows its rows.
    await page.getByTestId("run-thought").getByRole("button").click();
    await expect
      .element(page.getByText("Loading skill: revenue"))
      .toBeVisible();

    await expect.element(page.getByText("Omzet per SKU").first()).toBeVisible();
    await expect
      .element(page.getByRole("cell", { name: "D. COKLAT" }))
      .toBeVisible();

    // Nothing is spinning: a replayed turn is finished by definition.
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(0);
  });

  it("restores saved feedback and sends changes for the persisted assistant message", async () => {
    await renderStudio("read_only", false, "t-past");
    const like = page.getByRole("button", { name: "Like answer", exact: true });
    await expect.element(like).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("412 tokens")).toBeVisible();
    await page.getByRole("button", { name: "Dislike answer" }).click();
    await expect.element(like).toHaveAttribute("aria-pressed", "false");
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/feedback"));
    expect(String(call?.[0])).toContain("/threads/t-past/messages/m-assistant/feedback");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ feedback: "dislike" });
    // SPEC "User turn": primary text on a muted bubble, in both themes.
    const question = page.getByText("Omzet per SKU 3 bulan ke belakang").element();
    const bubble = question.parentElement!;
    const token = (className: string, property: "color" | "backgroundColor") => {
      const probe = document.createElement("span");
      probe.className = className;
      document.body.append(probe);
      const value = getComputedStyle(probe)[property];
      probe.remove();
      return value;
    };
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      try {
        expect(getComputedStyle(question).color).toBe(token("text-foreground", "color"));
        expect(getComputedStyle(bubble).backgroundColor).toBe(token("bg-muted", "backgroundColor"));
      } finally {
        document.documentElement.classList.remove("dark");
      }
    }
  });

  it("loads a thread that is selected after mount, without hanging", async () => {
    // The refresh path: the URL carries only an agent, then the "open the
    // newest conversation" effect supplies a thread id. Clearing the loading
    // flag inside a cancelled guard left the pane on "Opening the conversation"
    // forever, next to a sidebar full of history.
    await renderStudioWithLateThread();
    await expect
      .element(page.getByText(/Omzet tertinggi ada di/))
      .toBeVisible();
    await expect
      .element(page.getByText("Opening the conversation"))
      .not.toBeInTheDocument();
  });

  it("does not reopen the previous thread while New chat waits for the URL", async () => {
    await renderStudioWithStaleThreadAfterNewChat();
    await expect
      .element(page.getByText(/Omzet tertinggi ada di/))
      .toBeVisible();

    await page.getByRole("button", { name: "Start fresh" }).click();

    await expect
      .element(page.getByText("What would you like to work on?"))
      .toBeVisible();
    await new Promise((resolve) => window.setTimeout(resolve, 50));
    await expect
      .element(page.getByText(/Omzet tertinggi ada di/))
      .not.toBeInTheDocument();

    await page.getByRole("button", { name: "Top SKUs last quarter" }).click();

    const messageUrls = vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([input]) => String(input))
      .filter((url) => url.includes("/messages"));
    expect(
      messageUrls.some((url) => url.includes("/threads/t1/messages")),
    ).toBe(true);
    expect(
      messageUrls.some((url) => url.includes("/threads/t-past/messages")),
    ).toBe(false);
    await expect.element(page.getByText("Revenue per SKU")).toBeVisible();
  });
});
