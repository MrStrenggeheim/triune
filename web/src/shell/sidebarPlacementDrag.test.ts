import { expect, it } from "vitest";
import { type BranchConversation, SIDEBAR_PARENT_LABEL } from "@/lib/conversationBranches";
import { conversation } from "@/test/sidebarMockHelpers";
import { placementParent, placementTargetIds } from "./sidebarPlacementDrag";

it("offers the same authorized session classes for pickup and nesting", () => {
  const root = conversation("root", { agent_id: "agent" });
  const legacy: BranchConversation = {
    ...conversation("legacy"),
    branch: { source_conversation_id: root.id, reference_only: true, recovery: "replay" },
    labels: { "omnigent.side_chat": "1" },
  };
  const rejected = [
    conversation("agentless"),
    { ...root, id: "runtime", parent_session_id: "delegate-parent" },
    { ...root, id: "reader", permission_level: 1 },
    { ...root, id: "foreign", owner: "other" },
    { ...root, id: "archived", archived: true },
    { ...root, id: "pending", provisional: true },
  ];
  expect(placementParent(root, "owner")).toBeNull();
  expect(placementParent(legacy, "owner")).toBe(root.id);
  for (const row of rejected) expect(placementParent(row, "owner")).toBeUndefined();
  const source = { ...root, id: "source" };
  const child = { ...root, id: "child", labels: { [SIDEBAR_PARENT_LABEL]: source.id } };
  const targets = placementTargetIds(
    [root, legacy, source, child, ...rejected],
    source.id,
    null,
    "owner",
  );
  expect([...targets]).toEqual([root.id, legacy.id]);
});
