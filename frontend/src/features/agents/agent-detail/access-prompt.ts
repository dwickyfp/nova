import type { AccessCheckItem } from "@/features/agents/api";

const privilegeByKind: Record<string, string> = {
  table: "SELECT",
  database: "USAGE",
  function: "EXECUTE",
};

export function buildAccessGrantPrompt({
  agentName,
  roleName,
  gaps,
}: {
  agentName: string;
  roleName: string;
  gaps: AccessCheckItem[];
}): string {
  const permissions = gaps.map(
    (item) =>
      `- ${privilegeByKind[item.kind] ?? item.kind.toUpperCase()} on ${JSON.stringify(item.name)}`,
  );

  return [
    `Grant the existing role ${JSON.stringify(roleName)} the privileges required by agent ${JSON.stringify(agentName)}. Keep this exact role; do not create or suggest a replacement role.`,
    "",
    "LakeSpace Agent Verify Access found these missing privileges:",
    ...permissions,
    "",
    "First check what this role can already use, then grant only the privileges that are still missing. Verify Access reads the role's grants in the LakeSpace policy store.",
    ...(roleName.toUpperCase() === "ACCOUNTADMIN"
      ? [
          "ACCOUNTADMIN is protected against DROP, REVOKE, and ALTER ROLE; granting it a privilege is allowed.",
        ]
      : []),
    "Explain the changes and ask for my approval before applying them. Afterward, help me verify this agent's access again.",
  ].join("\n");
}
