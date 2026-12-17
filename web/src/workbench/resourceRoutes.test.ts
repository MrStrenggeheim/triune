// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it } from "vitest";
import { resourceSearch, workspaceFileUrl } from "./resourceRoutes";

const rebase = (path: string) => "/triune" + path;

it.each(["docs/My Notes.md", "Résumé/? & #%2F.md", "lib/.env"])(
  "round-trips the exact workspace path %s with a position",
  (path) => {
    const url = workspaceFileUrl("ws", "/work", "/work/" + path, rebase)!;
    expect(url.pathname.startsWith("/triune/w/ws/f/")).toBe(true);
    expect(url.search).toBe("");
    const params = new URLSearchParams(
      resourceSearch({ workspaceId: "ws" }, url.pathname, "?line=4&workspace=wrong&file=wrong"),
    );
    expect(Object.fromEntries(params)).toEqual({
      view: "workbench",
      workspace: "ws",
      file: path,
      line: "4",
    });
  },
);

it.each(["/outside/x", ".", "..", "lib/../a", "C:\\outside\\file", ""])(
  "does not silently reinterpret %s as a workspace-relative file",
  (path) => expect(workspaceFileUrl("ws", "/work", path, rebase)).toBeNull(),
);

it("keeps the path target authoritative and supports existing links", () => {
  const search = "?file=unrelated&workspace=foreign&comment=note";
  expect(resourceSearch({}, "/c/chat", search)).toBe(search);
  expect(resourceSearch({ attachmentId: "abc" }, "/c/chat/a/abc", search)).toBe(
    "?comment=note&attachment=abc",
  );
  expect(resourceSearch({ messageId: "turn" }, "/c/chat/m/turn", "?message=other")).toBe(
    "?message=turn",
  );
  expect(resourceSearch({ workspaceId: "ws" }, "/w/ws/f/%FF", search)).toBe("");
});
