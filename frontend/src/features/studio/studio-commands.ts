import { CREATE_SKILL_COMMAND } from "./skill-document";

export type StudioCommandGroup = "Commands";

export interface StudioCommand {
  /** What the composer inserts, including the leading slash. */
  name: string;
  /** Shown after the name when the command takes text. */
  argumentHint?: string;
  description: string;
  group: StudioCommandGroup;
}

/**
 * RULES §10b: the composer has no Deep research button, so a long
 * investigation starts from "/" like a skill.
 */
export const DEEP_RESEARCH_COMMAND = "/deep-research";

/** The question after "/deep-research", or null when the text is not that command. */
export function researchQuestion(value: string): string | null {
  const match = /^\/deep-research(?:\s+([\s\S]*))?$/.exec(value.trim());
  return match ? (match[1] ?? "").trim() : null;
}

export const STUDIO_COMMANDS: readonly StudioCommand[] = [
  {
    name: DEEP_RESEARCH_COMMAND,
    argumentHint: "<question>",
    description: "Break the question into several investigations and write a report. Takes a few minutes.",
    group: "Commands",
  },
  {
    name: CREATE_SKILL_COMMAND,
    argumentHint: "<task>",
    description: "Describe a task you repeat and draft a skill for it with Astro",
    group: "Commands",
  },
];

export function matchCommands(
  query: string,
  commands: readonly StudioCommand[] = STUDIO_COMMANDS,
): StudioCommand[] {
  query = query.toLowerCase();
  const starts = commands.filter((c) => c.name.slice(1).toLowerCase().startsWith(query));
  const contains = commands.filter(
    (c) => !starts.includes(c) && c.name.slice(1).toLowerCase().includes(query),
  );
  // Keep each group together so list order matches keyboard order.
  const groups = [...new Set(commands.map((c) => c.group))];
  return [...starts, ...contains].sort(
    (a, b) => groups.indexOf(a.group) - groups.indexOf(b.group),
  );
}
