// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import { MESSAGE_QUERY_PARAM, buildMessageDeepLink, findMessageElement } from "./messageDeepLink";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("buildMessageDeepLink", () => {
  it("uses a short message path under the current deployment", () => {
    expect(buildMessageDeepLink("item #1", "https://app.example/triune/c/chat")).toBe(
      "https://app.example/triune/c/chat/m/item%20%231",
    );
  });
  it("sets ?message= on the session URL and preserves other params", () => {
    const link = buildMessageDeepLink(
      "msg_abc",
      "https://app.example/c/conv_1?debug=1&file=README.md",
    );
    const url = new URL(link);
    expect(url.pathname).toBe("/c/conv_1");
    expect(url.searchParams.get(MESSAGE_QUERY_PARAM)).toBe("msg_abc");
    expect(url.searchParams.get("debug")).toBe("1");
    expect(url.searchParams.get("file")).toBe("README.md");
  });

  it("replaces an existing message param", () => {
    const link = buildMessageDeepLink("msg_new", "https://app.example/c/conv_1?message=msg_old");
    expect(new URL(link).searchParams.get(MESSAGE_QUERY_PARAM)).toBe("msg_new");
  });

  it("replaces the path target when copying another message from a short link", () => {
    expect(buildMessageDeepLink("new", "https://app.example/c/chat/m/old?message=ignored")).toBe(
      "https://app.example/c/chat/m/new",
    );
  });

  it.each([".", "..", "part/one", "part%2Fone"])(
    "uses the legacy query when the router cannot preserve the path segment %s",
    (id) => {
      const link = new URL(buildMessageDeepLink(id, "https://app.example/c/chat/m/old"));
      expect(link.pathname).toBe("/c/chat");
      expect(link.searchParams.get(MESSAGE_QUERY_PARAM)).toBe(id);
    },
  );
});

describe("findMessageElement", () => {
  // TRIUNE-FULL-AUDIT-b8aebc6a1b38b9
  it.skip("returns the element stamped with data-message-id", () => {
    document.body.innerHTML = `<div data-message-id="m1">hi</div>`;
    expect(findMessageElement("m1")?.textContent).toBe("hi");
    expect(findMessageElement("missing")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f6544ee8f94798
  it.skip("scopes duplicate message identities to the owning transcript", () => {
    document.body.innerHTML =
      '<aside><div data-message-id="same">other chat</div></aside><main><div data-message-id="same">active chat</div></main>';
    expect(findMessageElement("same", document.querySelector("main")!)?.textContent).toBe(
      "active chat",
    );
    expect(findMessageElement("missing", document.querySelector("main")!)).toBeNull();
  });
});
