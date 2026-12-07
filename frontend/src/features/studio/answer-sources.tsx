/**
 * L5 "Sources" row under an answer (`studio_chat.mjs` `sources`): whether the
 * answer is trusted, where it came from, and numbered source chips. A chip for
 * a call the run made opens that call in the run trace above.
 */
import { memo, useMemo } from "react";
import { Globe, ShieldCheck } from "lucide-react";
import type { CitationBlock } from "@/features/assistant/types";
import type { ToolEvidence } from "./evidence-health";
import { REVEAL_STEP_EVENT } from "./rail-model";
import { isSqlPreview } from "./tool-preview";
import type { RailStep } from "./thought-turn";
import { webCitationHref } from "./result-cards";

type Chip = { key: string; label: string; stepId?: string; href?: string; web?: boolean };

/** Where a statement reads from: `sales_semantic · refund_rate`, or its first table. */
function statementSource(sql: string): string | undefined {
  const view = /SEMANTIC_VIEW\s*\(\s*([\w.`"]+)(?:[\s\S]*?\bMETRICS\s+([\w.`"]+))?/i.exec(sql);
  if (view) return [view[1], view[2]].filter(Boolean).map((part) => part.replace(/[`"]/g, "")).join(" · ");
  const table = /\bFROM\s+([\w.`"]+)/i.exec(sql);
  return table ? table[1].replace(/[`"]/g, "") : undefined;
}

export function answerSourceChips(steps: RailStep[], citations: CitationBlock[]): Chip[] {
  const chips: Chip[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (step.kind !== "tool" || step.status !== "done" || !step.preview || !isSqlPreview(step.preview)) continue;
    const label = statementSource(step.preview);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    chips.push({ key: `step-${step.id}`, label, stepId: step.id });
  }
  citations.forEach((citation, index) => {
    const label = citation.title ?? citation.url ?? citation.source;
    if (!label || seen.has(label)) return;
    seen.add(label);
    chips.push({ key: `cite-${index}`, label, href: webCitationHref(citation.url) ?? undefined, web: citation.source === "web" });
  });
  return chips;
}

type Origin = { trusted: boolean; text: string } | null;

/** Trusted only when every governed result came from a published Semantic View with strong evidence. */
export function answerOrigin(evidence: ToolEvidence[] | undefined, chips: Chip[]): Origin {
  const items = evidence ?? [];
  if (items.length) {
    const semantic = items.some((item) => item.health.facts.semantic_grounding === "published" || item.health.facts.semantic_grounding === "draft");
    const trusted = items.every((item) => item.health.label === "strong" && item.health.facts.semantic_grounding === "published");
    return { trusted, text: semantic ? "From a Semantic View" : "From a query on your data" };
  }
  if (chips.some((chip) => chip.stepId)) return { trusted: false, text: "From a query on your data" };
  return null;
}

export const AnswerSources = memo(function AnswerSources({
  steps,
  citations,
  evidence,
}: {
  steps: RailStep[];
  citations: CitationBlock[];
  evidence?: ToolEvidence[];
}) {
  const lastDecision = [...steps].reverse().find((step) => step.kind === "tool" || step.label === "guard");
  const refusal = lastDecision?.label === "guard" && lastDecision.status === "denied";
  const chips = useMemo(() => answerSourceChips(refusal ? [] : steps, citations), [steps, citations, refusal]);
  const origin = answerOrigin(evidence, chips);
  if (!origin && !chips.length) return null;
  return (
    <div className="lakespace-chat-item flex min-h-[22px] flex-wrap items-center gap-1.5" data-testid="answer-sources">
      {origin?.trusted ? (
        <>
          <ShieldCheck aria-hidden="true" className="size-[13px] shrink-0 text-status-success" />
          <span className="type-caption-medium text-status-success">Trusted</span>
          <span aria-hidden="true" className="type-caption text-muted-foreground">·</span>
        </>
      ) : null}
      {origin ? <span className="type-caption text-ink-secondary">{origin.text}</span> : null}
      {chips.length ? (
        <ol className="contents" aria-label="Sources">
          {chips.map((chip, index) => {
            const body = (
              <>
                <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center rounded-[4px] bg-surface type-caption tabular-nums text-ink-secondary">
                  {index + 1}
                </span>
                {chip.web ? <Globe aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" /> : null}
                <span className="min-w-0 truncate">{chip.label}</span>
              </>
            );
            const className = "flex h-5 max-w-full min-w-0 items-center gap-[5px] rounded-md bg-muted ps-[3px] pe-[7px] type-caption text-ink-secondary";
            return (
              <li key={chip.key} className="min-w-0 max-w-full">
                {chip.stepId ? (
                  <button
                    type="button"
                    title="Show this call in the steps"
                    className={`${className} hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
                    onClick={() => window.dispatchEvent(new CustomEvent(REVEAL_STEP_EVENT, { detail: { stepId: chip.stepId } }))}
                  >
                    {body}
                  </button>
                ) : chip.href ? (
                  <a href={chip.href} target="_blank" rel="noopener noreferrer nofollow" className={`${className} hover:text-foreground`}>
                    {body}
                  </a>
                ) : (
                  <span className={className}>{body}</span>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
});
