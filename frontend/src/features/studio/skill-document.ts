import type { Skill } from "@/features/agents/api";

export const CREATE_SKILL_COMMAND = "/create-skill-with-chat";
/** SKILL.md and the files it refers to, together (C2). */
export const MAX_SKILL_BYTES = 5 * 1024 * 1024;
/** Text a skill may keep beside SKILL.md, by extension. */
export const SKILL_FILE_TYPES: Record<string, string> = {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
};
export const SKILL_AUTHOR_ID = "lakespace-skill-author";

export function skillDocument(skill: Skill): string {
  if (skill.body.trimStart().startsWith("---")) return skill.body;
  return `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}`;
}

export function extractSkillDraft(answer: string): string | null {
  const block =
    /^(`{3,})(?:skill|markdown|md)[ \t]*\r?\n(---\s*\n[\s\S]*?)\r?\n\1[ \t]*$/im.exec(
      answer,
    );
  return block?.[2] ?? null;
}
