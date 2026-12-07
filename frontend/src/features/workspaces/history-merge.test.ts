import { describe, expect, it } from "vitest";

import { avatarTone, mergeShares } from "./history-panel";
import type { WorkspaceEvent } from "./types";

const share = (id: number, principal: string, at: string, actor = "dwicky"): WorkspaceEvent =>
  ({
    id,
    entry_id: null,
    event_type: "shared",
    actor,
    actor_name: actor,
    actor_role: null,
    detail: { kind: "role", principal, permission: "edit" },
    created_at: at,
  }) as WorkspaceEvent;

const item = (event: WorkspaceEvent) => ({ at: event.created_at ?? "", event });

describe("History rows (02g)", () => {
  it("folds one person's shares made together into one row", () => {
    const merged = mergeShares([
      item(share(2, "FINANCE", "2026-12-04T02:30:20Z")),
      item(share(1, "SALES_READ", "2026-12-04T02:30:00Z")),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].shares?.map((event) => event.detail.principal)).toEqual(["SALES_READ", "FINANCE"]);
  });

  it("keeps shares apart when another person or a later hour made them", () => {
    expect(
      mergeShares([
        item(share(2, "FINANCE", "2026-12-04T02:30:20Z", "sara")),
        item(share(1, "SALES_READ", "2026-12-04T02:30:00Z")),
      ]),
    ).toHaveLength(2);
    expect(
      mergeShares([
        item(share(2, "FINANCE", "2026-12-04T05:30:00Z")),
        item(share(1, "SALES_READ", "2026-12-04T02:30:00Z")),
      ]),
    ).toHaveLength(2);
  });

  it("draws you in Lake and others in a stable avatar tone", () => {
    expect(avatarTone("Dwicky F.", true)).toContain("avatar-lake");
    expect(avatarTone("Sara M.", false)).toBe(avatarTone("Sara M.", false));
    expect(avatarTone("Sara M.", false)).not.toContain("avatar-lake");
  });
});
