import { api } from "@/lib/api-client";

export type StorySlice = { dimension: string; value: string };
export type SeriesPoint = { date: string; value: number; count: number };
export type StoryDriver = {
  dimension: string;
  value: string;
  before: number;
  after: number;
  change: number;
  /** The value on the edition weekday, oldest week first, ending on the edition day. */
  weeks?: number[];
};
/** One governed query the reader reproduced before the story existed for them. */
export type VerificationCheck = {
  metric: string;
  metric_label: string;
  dimension: string | null;
  dimension_label: string | null;
  scope: "total" | "slice" | "group";
  rows: number;
};
/** A whole-view total of one News metric on the edition day. */
export type Condition = {
  metric: string;
  metric_label: string;
  unit: string | null;
  value: number;
  before: number;
  change: number;
  relative_change: number | null;
  impact: "favorable" | "unfavorable" | "neutral" | null;
  series: SeriesPoint[];
};
/** The reader's own arrangement of the paper ("Your desks"). */
export type NewsPreferences = {
  version: 1;
  order: string[];
  hidden: string[];
  front_page: "critical" | "material";
  learn: boolean;
  /** Stored wish to get critical stories by email; delivery is not built yet. */
  email_critical?: boolean;
};
export type EditionDay = {
  date: string;
  number: number | null;
  /** Counts and lead appear only for editions the reader has proven recently. */
  critical: number | null;
  material: number | null;
  lead: { headline: string; severity: "warning" | "critical" } | null;
};
export type BusinessRule = {
  source: "metric" | "dimension" | "view" | "threshold";
  name: string;
  text: string;
};
export type StoryNarrative = {
  headline: string;
  deck: string;
  what_happened: string;
  why_it_matters: string;
  what_to_check: string;
};
export type Story = {
  id: string;
  revision: number;
  view_id: string;
  semantic_version: number;
  metric: string;
  metric_label: string;
  unit: string | null;
  slice: StorySlice | null;
  edition_date: string;
  baseline_dates: string[];
  before: number;
  after: number;
  change: number;
  relative_change: number | null;
  severity: "warning" | "critical";
  rank: number;
  confidence: string;
  series: SeriesPoint[];
  drivers: StoryDriver[];
  narrative: StoryNarrative;
  business_rules: BusinessRule[];
  narrative_source: "template" | "model";
  /** Good or bad for the business as the model judged the metric; null when unjudged. */
  impact?: "favorable" | "unfavorable" | "neutral" | null;
  /** Verified strings the page may emphasise inside the narrative. */
  highlights?: { text: string; kind: "change" | "figure" | "subject" }[];
  /** This reader's own reaction and where the story sits in their order. */
  reaction?: Reaction | null;
  score?: number;
  head?: boolean;
  reason?: string;
  /** The Semantic View the story comes from; the desk it belongs to. */
  view_name?: string;
  /** How many governed queries the reader reproduced for this story. */
  verified_queries?: number;
  verification?: VerificationCheck[];
  /** A slice story's other values of its dimension, for a reader who can read them all. */
  peers?: StoryDriver[];
  /** The other values' average per day ("Other cities"). */
  comparison?: SeriesPoint[];
  /** Business events on the story's days: the day its slice moved to a new value. */
  events?: StoryEvent[];
  /** Map centres [lat, lon] for the city values the story names; empty without two known cities. */
  places?: Record<string, [number, number]>;
};
export type StoryEvent = { date: string; dimension: string; value: string; previous?: string | null };
export type Reaction = "like" | "dislike";

export type IncidentStatus =
  | "OPEN"
  | "TRIAGED"
  | "INVESTIGATING"
  | "DECISION_PENDING"
  | "ACTION_IN_PROGRESS"
  | "OBSERVING"
  | "RESOLVED"
  | "DISMISSED";
export type CausalStatus = "arithmetic" | "association" | "unknown";
export type IncidentSignal = {
  id: string;
  source: { type: "NEWSROOM_STORY" | "MONITOR_NEWS_ITEM"; id: string };
  semantic_view_id: string;
  metric: string;
  concept: { id: string; qualified_name: string; label: string } | null;
  binding: "BOUND" | "ONTOLOGY_UNBOUND" | "NO_RELEASE";
  direction: "increase" | "decrease";
  severity: "info" | "warning" | "critical";
  window: { start: string; end: string };
};
export type InvestigationUpdate = {
  id: string;
  revision: number;
  status: "PENDING_REVIEW" | "APPROVED" | "REJECTED";
  summary: string;
  claims: { statement: string; causal_status: CausalStatus }[];
  author: string;
  can_review: boolean;
  review: { principal: string; decision: "APPROVE" | "REJECT"; rationale: string; at: string } | null;
  created_at: string;
};
export type Incident = {
  id: string;
  revision: number;
  status: IncidentStatus;
  severity: "info" | "warning" | "critical";
  causal_status: "unknown";
  note: string;
  signals: IncidentSignal[];
  grouping: {
    signal_id: string;
    rule: "opened" | "same_concept" | "related_concepts" | "same_metric";
    with_signal_id: string | null;
  }[];
  transitions: {
    from_status: IncidentStatus;
    to_status: IncidentStatus;
    principal: string;
    reason: string;
    at: string;
  }[];
  updates: InvestigationUpdate[];
};
export type InvestigationHandoff = {
  handoff_status: "READY";
  incident_id: string;
  mission_id: string;
  thread_id: string;
  agent_id: string;
  prompt: string;
};
export type StoryDetail = Story & {
  view_name: string;
  pressed_at: string;
  edition_number?: number | null;
};
export type NewspaperSection = {
  view_id: string;
  name: string;
  edition_date: string;
  pressed_at: string;
  /** The view's running edition number; absent on editions pressed before numbering. */
  number?: number | null;
  /** Governed queries the reader reproduced for this view's edition. */
  checks?: number;
  timezone?: string | null;
  next_edition_at?: string | null;
  /** The masthead name from this desk's News settings; null shows "News". */
  paper_name?: string | null;
  /** The reader hid this desk; its critical stories still reach the front page. */
  hidden?: boolean;
  conditions?: Condition[];
  stories: Story[];
};
export type Newspaper = {
  edition_date: string | null;
  edition_number?: number | null;
  sections: NewspaperSection[];
  /** Story ids this reader opened in this edition. */
  read?: string[];
  preferences?: NewsPreferences;
};

export const newspaperApi = {
  read: (edition?: string, signal?: AbortSignal) =>
    api.get<Newspaper>(
      `/intelligence/newspaper${edition ? `?edition=${encodeURIComponent(edition)}` : ""}`,
      signal,
    ),
  /** The edition days of one month ("YYYY-MM") for the edition picker. */
  editions: (month: string, signal?: AbortSignal) =>
    api.get<{ month: string; days: EditionDay[] }>(
      `/intelligence/newspaper/editions?month=${encodeURIComponent(month)}`,
      signal,
    ),
  preferences: (signal?: AbortSignal) =>
    api.get<NewsPreferences>("/intelligence/newspaper/preferences", signal),
  savePreferences: (preferences: NewsPreferences) =>
    api.put<NewsPreferences>("/intelligence/newspaper/preferences", preferences),
  /** Record that the reader opened a story; it counts toward the end of the edition. */
  markRead: (id: string) =>
    api.post<{ id: string; read: boolean }>(
      `/intelligence/stories/${encodeURIComponent(id)}/read`,
      {},
    ),
  react: (id: string, reaction: Reaction | null) =>
    api.put<{ id: string; reaction: Reaction | null }>(
      `/intelligence/stories/${encodeURIComponent(id)}/feedback`,
      { reaction },
    ),
  story: (id: string, signal?: AbortSignal) =>
    api.get<StoryDetail>(
      `/intelligence/stories/${encodeURIComponent(id)}`,
      signal,
    ),
  /** Every incident the reader can see a signal of, closed ones included. */
  incidents: (signal?: AbortSignal) =>
    api.get<Incident[]>("/intelligence/incidents?include_closed=true", signal),
  incident: (storyId: string, signal?: AbortSignal) =>
    api.get<{ incident: Incident | null }>(
      `/intelligence/stories/${encodeURIComponent(storyId)}/incident`,
      signal,
    ),
  /** Open a Studio Mission for a story with the given agent. */
  investigate: (storyId: string, agentId: string) =>
    api.post<InvestigationHandoff>(
      `/intelligence/stories/${encodeURIComponent(storyId)}/investigate`,
      { agent_id: agentId },
    ),
  reviewUpdate: (
    incidentId: string,
    updateId: string,
    body: { decision: "APPROVE" | "REJECT"; rationale: string; operation_id: string },
  ) =>
    api.post<Incident>(
      `/intelligence/incidents/${encodeURIComponent(incidentId)}/updates/${encodeURIComponent(updateId)}/review`,
      body,
    ),
};
