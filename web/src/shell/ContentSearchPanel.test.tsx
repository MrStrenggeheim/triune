// Modified for Triune.
import { WorkbenchWorkspaceProvider, type WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { authenticatedFetch } from "@/lib/identity";
import { getNotificationSnapshot, notify, removeNotification } from "@/lib/notifications";
import { ContentSearchPanel } from "./ContentSearchPanel";

vi.mock("@/lib/identity", () => ({
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "actor@example.test",
}));
vi.mock("@/hooks/usePermissions", () => ({ useCanEdit: () => true }));
afterEach(() => {
  cleanup();
  for (const entry of getNotificationSnapshot().entries) removeNotification(entry.id);
  vi.resetAllMocks();
});

function visibleNotice(title: string, type: "info" | "warning") {
  return expect.objectContaining({ title, type, visible: true });
}

const workspace: WorkbenchWorkspace = {
  id: "selected",
  root: "/selected",
  host_id: "host",
  target_kind: "host",
  capabilities: ["files", "search"],
  permission_level: 2,
};

it.each([false, true])(
  "supports explicit searches, filters and preserved results (workspace=%s)",
  async (selected) => {
    vi.mocked(authenticatedFetch).mockImplementation(
      async () => new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
    );
    const client = new QueryClient();
    const view = (request: number) => (
      <StrictMode>
        <QueryClientProvider client={client}>
          <WorkbenchWorkspaceProvider value={selected ? workspace : null}>
            <ContentSearchPanel
              key={request}
              conversationId={selected ? `chat-${request}` : "session-one"}
              onFileSelect={vi.fn()}
            />
          </WorkbenchWorkspaceProvider>
        </QueryClientProvider>
      </StrictMode>
    );
    const { rerender } = render(view(1));
    expect(authenticatedFetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "  needle  " } });
    const filters = screen.getByRole("button", { name: "Filter files" });
    expect(screen.getByRole("group", { name: "Search options" })).toBeInTheDocument();
    expect(filters).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("Include")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
    expect(filters).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByLabelText("Include")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Include"), { target: { value: "src/**" } });
    fireEvent.change(screen.getByLabelText("Exclude"), { target: { value: "*.test.ts" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
    expect(filters).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("Include")).not.toBeVisible();
    expect(authenticatedFetch).not.toHaveBeenCalled();
    fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
    expect(await screen.findByText(/No matches for/)).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toHaveValue("  needle  ");
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
    fireEvent.change(screen.getByLabelText("Include"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Exclude"), { target: { value: "" } });
    fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(2));
    const cleared = new URL(String(vi.mocked(authenticatedFetch).mock.calls[1][0]), "http://test");
    expect(cleared.pathname).toBe(
      `${selected ? "/v1/workbench-workspaces/selected" : "/v1/sessions/session-one"}/resources/environments/default/content-search`,
    );
    expect(cleared.searchParams.get("include")).toBe("");
    expect(cleared.searchParams.get("exclude")).toBe("");
    expect(await screen.findByText(/No matches for/)).toBeInTheDocument();
    rerender(view(2));
    expect(screen.getByRole("searchbox")).toHaveValue("  needle  ");
    expect(screen.getByText(/No matches for/)).toBeInTheDocument();
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  },
);

it("submits content and options explicitly, highlights results and opens the exact position", async () => {
  const onFileSelect = vi.fn();
  let resolve!: (response: Response) => void;
  vi.mocked(authenticatedFetch).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const client = new QueryClient();
  const view = (conversationId: string) => (
    <QueryClientProvider client={client}>
      <ContentSearchPanel
        key={conversationId}
        conversationId={conversationId}
        onFileSelect={onFileSelect}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view("session-one"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "  Needle.*  " } });
  fireEvent.click(screen.getByLabelText("Match case"));
  fireEvent.click(screen.getByLabelText("Use regular expression"));
  fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
  fireEvent.change(screen.getByLabelText("Include"), { target: { value: "src/**, *.{py,txt}" } });
  fireEvent.change(screen.getByLabelText("Exclude"), {
    target: { value: "**/tests/**, a & b/**" },
  });
  expect(authenticatedFetch).not.toHaveBeenCalled();
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
  const url = new URL(String(vi.mocked(authenticatedFetch).mock.calls[0][0]), "http://test");
  expect(url.pathname).toBe(
    "/v1/sessions/session-one/resources/environments/default/content-search",
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    q: "  Needle.*  ",
    case_sensitive: "true",
    regex: "true",
    whole_word: "false",
    use_ignore: "true",
    path: "",
    include: "src/**, *.{py,txt}",
    exclude: "**/tests/**, a & b/**",
  });
  expect(screen.getByText("Searching…")).toBeInTheDocument();
  resolve(
    new Response(
      JSON.stringify({
        matches: [
          {
            path: "src/main.py",
            line: 351,
            column: 4,
            text: "😀 Needle",
            match_start: 3,
            match_end: 9,
          },
        ],
        truncated: true,
        warning: null,
      }),
    ),
  );
  const result = await screen.findByRole("button", { name: "Open src/main.py at line 351" });
  expect(screen.getByText("Needle").tagName).toBe("MARK");
  const truncationWarning = expect.objectContaining({
    type: "warning",
    title: expect.stringContaining("Showing the first 1 matches"),
    visible: true,
  });
  expect(screen.getByRole("status")).toHaveTextContent("First 1 matches in 1 files");
  expect(getNotificationSnapshot().entries).not.toContainEqual(truncationWarning);
  fireEvent.click(result);
  expect(onFileSelect).toHaveBeenCalledWith("src/main.py", { line: 351, column: 4 });

  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unsent draft" } });
  rerender(view("session-two"));
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(screen.getByLabelText("Match case")).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByLabelText("Include")).toHaveValue("");
  expect(screen.getByLabelText("Exclude")).toHaveValue("");
  expect(screen.queryByRole("button", { name: /Open src\/main.py/ })).not.toBeInTheDocument();
  rerender(view("session-one"));
  expect(screen.getByRole("searchbox")).toHaveValue("unsent draft");
  expect(screen.getByLabelText("Match case")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByLabelText("Use regular expression")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByLabelText("Include")).toHaveValue("src/**, *.{py,txt}");
  expect(screen.getByLabelText("Exclude")).toHaveValue("**/tests/**, a & b/**");
  expect(screen.getByRole("button", { name: "Filter files" })).toBeInTheDocument();
  expect(screen.getByText(/matches.*Needle/)).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("First 1 matches in 1 files");
  fireEvent.click(screen.getByRole("button", { name: "Open src/main.py at line 351" }));
  expect(onFileSelect).toHaveBeenLastCalledWith("src/main.py", { line: 351, column: 4 });
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "retires only the current Finder cap warning and preserves real warnings (mixed=%s)",
  async (mixed) => {
    const cap = "Showing the first 1 matches. Narrow your query for more results.";
    const genuine = "Some very long matching lines were omitted.";
    const owner = "cap-notice-" + mixed;
    const id = "explorer-search:" + owner + ":search";
    const other = id + "-other";
    notify({ id, type: "warning", title: cap });
    notify({ id: other, type: "warning", title: cap });
    try {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            matches: [
              { path: "a.txt", line: 1, column: 1, text: "needle", match_start: 0, match_end: 6 },
            ],
            truncated: true,
            warning: mixed ? cap + " " + genuine : cap,
          }),
        ),
      );
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ContentSearchPanel conversationId={owner} onFileSelect={vi.fn()} />
        </QueryClientProvider>,
      );
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
      fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
      expect(await screen.findByText("First 1 matches in 1 files for “needle”.")).toBeVisible();
      const entries = getNotificationSnapshot().entries;
      expect(entries.find((entry) => entry.id === other)?.title).toBe(cap);
      expect(entries.find((entry) => entry.id === id)?.title).toBe(mixed ? genuine : undefined);
    } finally {
      removeNotification(id);
      removeNotification(other);
    }
  },
);

it("keeps an in-flight search across switches without mixing conversations", async () => {
  let resolveFirst!: (response: Response) => void;
  vi.mocked(authenticatedFetch)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
    );
  const client = new QueryClient();
  const view = (conversationId: string) => (
    <QueryClientProvider client={client}>
      <ContentSearchPanel
        key={conversationId}
        conversationId={conversationId}
        onFileSelect={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view("session-one"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "first" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
  const firstSignal = vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal;
  rerender(view("session-two"));
  expect(firstSignal?.aborted).toBe(false);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "second" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  expect(await screen.findByText("No matches for “second”.")).toBeInTheDocument();
  expect(firstSignal?.aborted).toBe(false);
  rerender(view("session-one"));
  expect(screen.getByText("Searching…")).toBeInTheDocument();
  expect(screen.getByRole("searchbox")).toHaveValue("first");
  rerender(view("session-two"));
  resolveFirst(new Response(JSON.stringify({ matches: [], truncated: false, warning: null })));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.getByText("No matches for “second”.")).toBeInTheDocument();
  rerender(view("session-one"));
  expect(await screen.findByText("No matches for “first”.")).toBeInTheDocument();
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});

it.each(["typing", "submit"])(
  "supersedes a pending first search through %s and ignores its late response",
  async (trigger) => {
    let resolveFirst!: (response: Response) => void;
    vi.mocked(authenticatedFetch)
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
      );
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <ContentSearchPanel conversationId="superseded" onFileSelect={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "first" } });
    fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const firstSignal = vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal;
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "second" } });
    if (trigger === "submit") fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
    expect(await screen.findByText("No matches for “second”.")).toBeVisible();
    expect(firstSignal?.aborted).toBe(true);
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    const latestUrl = new URL(
      String(vi.mocked(authenticatedFetch).mock.calls[1][0]),
      "http://test",
    );
    expect(latestUrl.searchParams.get("q")).toBe("second");
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ matches: [], truncated: false, warning: null })));
    });
    expect(screen.getByText("No matches for “second”.")).toBeVisible();
    expect(screen.queryByText("No matches for “first”.")).not.toBeInTheDocument();
    expect(client.getQueryData(["content-search-result", "superseded", ""])).toMatchObject({
      query: "second",
    });
  },
);

it.each([
  "Some files or ignore rules could not be read.",
  "Search stopped after 15 seconds. Narrow your query and try again.",
])("retains the independent runner warning in the feed: %s", async (warning) => {
  let resolveRetry!: (response: Response) => void;
  vi.mocked(authenticatedFetch)
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: "regex parse error" })))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel conversationId="session-one" onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("button", { name: "Cancel search" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  expect(await screen.findByText("No matches for “needle”.")).toBeInTheDocument();
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  await waitFor(() =>
    expect(getNotificationSnapshot().entries).toContainEqual(
      expect.objectContaining({ title: "regex parse error", visible: true }),
    ),
  );
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  expect(await screen.findByText("Searching…")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  const match = { path: "a.txt", line: 1, column: 1, text: "needle", match_start: 0, match_end: 6 };
  resolveRetry(new Response(JSON.stringify({ matches: [match], truncated: true, warning })));
  expect(await screen.findByText("1 matches in 1 files for “needle”.")).toBeInTheDocument();
  expect(getNotificationSnapshot().entries).toContainEqual(
    expect.objectContaining({ title: warning, visible: true }),
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-28118fe22fd1bf
it.skip.each([
  [502, "<html>Bad gateway</html>"],
  [200, ""],
  [200, "{}"],
  [200, "null"],
])("handles an invalid search response (%s, %s)", async (status, body) => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(body, { status }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel conversationId="session-one" onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  expect(await screen.findByRole("alert")).toHaveTextContent("Content search is unavailable.");
});

it("searches after typing, exposes whole-word and ignore controls, and cancels an active search", async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(authenticatedFetch).mockImplementation((_url, options) => {
    signal = options?.signal as AbortSignal;
    return new Promise<Response>(() => {});
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel conversationId="debounced" scope="src" onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByLabelText("Match whole word"));
  fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
  fireEvent.click(screen.getByLabelText("Use ignore files"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
  const url = new URL(String(vi.mocked(authenticatedFetch).mock.calls[0][0]), "http://test");
  expect(url.searchParams.get("path")).toBe("src");
  expect(url.searchParams.get("whole_word")).toBe("true");
  expect(url.searchParams.get("use_ignore")).toBe("false");
  expect(screen.getByRole("button", { name: "Hide hidden files" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel search" }));
  expect(signal?.aborted).toBe(true);
  expect(screen.getByRole("searchbox")).toHaveFocus();
  await waitFor(() => expect(screen.queryByText("Searching…")).not.toBeInTheDocument());
});

// TRIUNE-FULL-AUDIT-63fdf013c1dc32
it.skip.each(["standalone", "embedded"] as const)(
  "includes hidden paths by default and preserves file filters when toggled in %s search",
  async (entry) => {
    const requestExcludes: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
      const exclude =
        entry === "embedded"
          ? JSON.parse(String(options?.body)).exclude
          : new URL(String(url), "http://test").searchParams.get("exclude");
      requestExcludes.push(exclude);
      const hiddenMatch = {
        path: "src/.env",
        line: 1,
        column: 1,
        text: "needle",
        match_start: 0,
        match_end: 6,
      };
      return new Response(
        JSON.stringify({
          matches: exclude?.endsWith(",.*") ? [] : [hiddenMatch],
          truncated: false,
          warning: null,
        }),
      );
    });
    const client = new QueryClient();
    render(
      entry === "embedded" ? (
        embeddedPanel(client, { active: true, changedPaths: ["src/.env"] })
      ) : (
        <QueryClientProvider client={client}>
          <ContentSearchPanel
            viewId="search-hidden"
            conversationId="session-one"
            onFileSelect={vi.fn()}
          />
        </QueryClientProvider>
      ),
    );
    const find = screen.getByRole("searchbox");
    fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
    const eye = screen.getByRole("button", { name: "Hide hidden files" });
    expect(eye).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByLabelText("Exclude"), { target: { value: "*.test.ts" } });
    fireEvent.change(find, { target: { value: "needle" } });
    submitFind();
    expect(await screen.findByRole("button", { name: "Open src/.env at line 1" })).toBeVisible();
    expect(requestExcludes).toEqual(["*.test.ts"]);
    fireEvent.click(eye);
    expect(screen.getByRole("button", { name: "Show hidden files" })).toBe(eye);
    expect(eye).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
    expect(requestExcludes).toEqual(["*.test.ts", "*.test.ts,.*"]);
    expect(screen.getByLabelText("Exclude")).toHaveValue("*.test.ts");
    fireEvent.click(eye);
    expect(await screen.findByRole("button", { name: "Open src/.env at line 1" })).toBeVisible();
    await waitFor(() =>
      expect(requestExcludes).toEqual(["*.test.ts", "*.test.ts,.*", "*.test.ts"]),
    );
  },
);

// TRIUNE-FULL-AUDIT-5f9fc0d8079dc9
it.skip("clears and refocuses each field independently", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel conversationId="clear-fields" onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  const find = screen.getByRole("searchbox");
  const replace = screen.getByRole("textbox", { name: "Replace with" });
  expect(screen.queryByRole("button", { name: /^Clear/ })).not.toBeInTheDocument();
  fireEvent.change(find, { target: { value: "needle" } });
  fireEvent.change(replace, { target: { value: "thread" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear replacement" }));
  expect(replace).toHaveValue("");
  expect(replace).toHaveFocus();
  expect(find).toHaveValue("needle");
  expect(screen.queryByRole("button", { name: "Clear replacement" })).not.toBeInTheDocument();
  fireEvent.change(replace, { target: { value: "thread" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(find).toHaveValue("");
  expect(find).toHaveFocus();
  expect(replace).toHaveValue("thread");
  expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-8c51cb4e3ca78b
it.skip("pins a search folder while browsing changes and opens replace from its shortcut request", async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(
    new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
  );
  const client = new QueryClient();
  const view = (scope: string, replaceFocusNonce = 0) => (
    <QueryClientProvider client={client}>
      <ContentSearchPanel
        conversationId="scope"
        scope={scope}
        replaceFocusNonce={replaceFocusNonce}
        replaceOpen={replaceFocusNonce > 0}
        onFileSelect={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view("src"));
  fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
  fireEvent.click(screen.getByLabelText("Pin search folder"));
  rerender(view("tests", 1));
  expect(screen.getByLabelText("Search folder")).toHaveValue("src");
  expect(await screen.findByLabelText("Replace with")).toBeVisible();
  await waitFor(() => expect(screen.getByLabelText("Replace with")).toHaveFocus());
  fireEvent.click(screen.getByLabelText("Pin search folder"));
  expect(screen.getByLabelText("Search folder")).toHaveValue("tests");
});

it.each([false, true])(
  "previews selected replacements, applies searched snapshots and can undo them (workspace=%s)",
  async (selected) => {
    const match = {
      id: "main:0:6",
      path: "src/main.py",
      relative_path: "main.py",
      line: 1,
      column: 1,
      text: "needle",
      match_start: 0,
      match_end: 6,
      start_byte: 0,
      end_byte: 6,
      sha256: "snapshot-hash",
    };
    const posts: Record<string, unknown>[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
      expect(String(url)).toContain(
        `${selected ? "/v1/workbench-workspaces/selected" : "/v1/sessions/replace"}/resources/environments/default/content-`,
      );
      if (options?.method !== "POST")
        return new Response(JSON.stringify({ matches: [match], truncated: false, warning: null }));
      const body = JSON.parse(String(options.body));
      posts.push(body);
      if (body.action === "preview")
        return new Response(
          JSON.stringify({
            previews: [
              { id: match.id, path: "main.py", line: 1, before: "needle", after: "thread" },
            ],
            errors: [],
          }),
        );
      if (body.action === "apply")
        return new Response(
          JSON.stringify({ applied: ["main.py"], matches: 1, errors: [], undo_id: "undo-token" }),
        );
      return new Response(JSON.stringify({ restored: ["main.py"], errors: [], undo_id: null }));
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkbenchWorkspaceProvider value={selected ? workspace : null}>
          <ContentSearchPanel
            conversationId="replace"
            scope="src"
            replaceOpen
            onFileSelect={vi.fn()}
          />
        </WorkbenchWorkspaceProvider>
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
    fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
    expect(
      await screen.findByRole("button", { name: "Open src/main.py at line 1" }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "thread" } });
    fireEvent.click(screen.getByLabelText("Preserve case"));
    expect(screen.getByLabelText("Preserve case")).toHaveAttribute("aria-pressed", "true");
    const preview = screen.getByRole("button", { name: "Preview" });
    expect(preview).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(preview);
    expect(preview).toHaveAccessibleName("Preview");
    expect(preview).toHaveAttribute("aria-pressed", "true");
    expect((await screen.findByText("thread")).tagName).toBe("INS");
    expect(screen.getByText("needle").tagName).toBe("DEL");
    expect(posts[0]).toMatchObject({
      action: "preview",
      path: "src",
      query: "needle",
      replacement: "thread",
      preserve_case: true,
      matches: [match],
    });
    expect(posts).toHaveLength(1);
    fireEvent.click(preview);
    expect(preview).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("thread")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect(getNotificationSnapshot().entries).toContainEqual(
        visibleNotice("Replaced 1 match in 1 file.", "info"),
      ),
    );
    expect(posts[1]).toMatchObject({ action: "apply", matches: [match] });
    fireEvent.keyDown(screen.getByRole("button", { name: "More search actions" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Undo replacement" }));
    await waitFor(() =>
      expect(getNotificationSnapshot().entries).toContainEqual(
        visibleNotice("Restored 1 file.", "info"),
      ),
    );
    expect(posts[2]).toMatchObject({ action: "undo", path: "src", undo_id: "undo-token" });
  },
);

// TRIUNE-FULL-AUDIT-b4ed91f8466994
it.skip("uses shared replacement checkboxes with mixed, all and empty selection states", async () => {
  const matches = [1, 2, 3].map((line) => ({
    id: `a:${line}`,
    path: "a.txt",
    line,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    sha256: line === 3 ? null : "snapshot",
  }));
  vi.mocked(authenticatedFetch).mockResolvedValue(
    new Response(JSON.stringify({ matches, truncated: false, warning: null })),
  );
  const onFileSelect = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel
        conversationId="selection"
        embedded={{ active: true, modeControl: null }}
        onFileSelect={onFileSelect}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  const open = await screen.findByRole("button", { name: "Open a.txt at line 1" });
  expect(screen.queryByRole("checkbox", { name: /^Select / })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  const all = await screen.findByRole("checkbox", { name: "Select all matches" });
  const first = screen.getByRole("checkbox", { name: "Select a.txt line 1 column 1" });
  const second = screen.getByRole("checkbox", { name: "Select a.txt line 2 column 1" });
  const unavailable = screen.getByRole("checkbox", { name: "Select a.txt line 3 column 1" });
  expect(all).toBeChecked();
  expect(unavailable).toBeDisabled();
  expect(unavailable).not.toBeChecked();
  fireEvent.click(first);
  expect(all).toBePartiallyChecked();
  expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
  fireEvent.click(all);
  expect(all).toBeChecked();
  expect(first).toBeChecked();
  expect(second).toBeChecked();
  expect(unavailable).not.toBeChecked();
  fireEvent.click(all);
  expect(all).not.toBeChecked();
  expect(all).not.toBePartiallyChecked();
  expect(first).not.toBeChecked();
  expect(second).not.toBeChecked();
  expect(screen.getByRole("button", { name: "Preview" })).toBeDisabled();
  fireEvent.click(first);
  expect(all).toBePartiallyChecked();
  fireEvent.click(second);
  expect(all).toBeChecked();
  expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
  fireEvent.click(first);
  expect(onFileSelect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Hide replace" }));
  expect(screen.queryByRole("checkbox", { name: /^Select / })).toBeNull();
  fireEvent.click(open);
  expect(onFileSelect).toHaveBeenCalledWith("a.txt", { line: 1, column: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  expect(screen.getByRole("checkbox", { name: "Select all matches" })).toBePartiallyChecked();
  expect(screen.getByRole("checkbox", { name: "Select a.txt line 1 column 1" })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Select a.txt line 2 column 1" })).toBeChecked();
});

// TRIUNE-FULL-AUDIT-103170062b8705
it.skip("keeps replacement visible for ordinary search focus requests", () => {
  const client = new QueryClient();
  const view = (nonce: number, replaceOpen = false) => (
    <QueryClientProvider client={client}>
      <ContentSearchPanel
        conversationId="focus-search"
        replaceFocusNonce={nonce}
        replaceOpen={replaceOpen}
        onFileSelect={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view(1));
  expect(screen.getByRole("button", { name: "Replace" })).toBeVisible();
  expect(screen.getByLabelText("Replace with")).toBeVisible();
  rerender(view(2, true));
  expect(screen.getByLabelText("Replace with")).toBeVisible();
  rerender(view(3));
  expect(screen.getByLabelText("Replace with")).toBeVisible();
});

it("reruns live search when returning to the draft restored at mount", async () => {
  const client = new QueryClient();
  client.setQueryData(["content-search-input", "restored-draft"], { query: "needle" });
  vi.mocked(authenticatedFetch).mockImplementation(
    async () => new Response(JSON.stringify({ matches: [], truncated: false, warning: null })),
  );
  render(
    <QueryClientProvider client={client}>
      <ContentSearchPanel conversationId="restored-draft" onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "other" } });
  expect(await screen.findByText("No matches for “other”.")).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
});

it("retains undo when replacement completes after the search panel closes", async () => {
  const client = new QueryClient();
  const match = {
    id: "a:0:6",
    path: "a.txt",
    relative_path: "a.txt",
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    start_byte: 0,
    end_byte: 6,
    sha256: "snapshot",
  };
  let finishApply!: (response: Response) => void;
  vi.mocked(authenticatedFetch).mockImplementation(async (_url, options) => {
    if (options?.method !== "POST")
      return new Response(JSON.stringify({ matches: [match], truncated: false, warning: null }));
    const body = JSON.parse(String(options.body));
    if (body.action === "preview")
      return new Response(
        JSON.stringify({
          previews: [{ id: match.id, path: "a.txt", line: 1, before: "needle", after: "thread" }],
          errors: [],
        }),
      );
    if (body.action === "apply")
      return new Promise<Response>((resolve) => {
        finishApply = resolve;
      });
    return new Response(JSON.stringify({ restored: ["a.txt"], errors: [], undo_id: null }));
  });
  const view = (open: boolean) => (
    <QueryClientProvider client={client}>
      {open && <ContentSearchPanel conversationId="recover" replaceOpen onFileSelect={vi.fn()} />}
    </QueryClientProvider>
  );
  const { rerender } = render(view(true));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  await screen.findByRole("button", { name: "Open a.txt at line 1" });
  fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "thread" } });
  fireEvent.click(screen.getByRole("button", { name: "Replace" }));
  await waitFor(() => expect(finishApply).toBeDefined());
  rerender(view(false));
  finishApply(
    new Response(
      JSON.stringify({ applied: ["a.txt"], matches: 1, errors: [], undo_id: "recoverable-token" }),
    ),
  );
  await waitFor(() =>
    expect(client.getQueryData(["content-search-undo", "recover", "actor@example.test"])).toEqual({
      id: "recoverable-token",
      path: "",
    }),
  );
  rerender(view(true));
  fireEvent.keyDown(screen.getByRole("button", { name: "More search actions" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Undo replacement" }));
  await waitFor(() =>
    expect(getNotificationSnapshot().entries).toContainEqual(
      visibleNotice("Restored 1 file.", "info"),
    ),
  );
});

it("disables replacement previews while displayed results belong to an older query", async () => {
  const match = {
    id: "a:0:6",
    path: "a.txt",
    relative_path: "a.txt",
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    start_byte: 0,
    end_byte: 6,
    sha256: "snapshot",
  };
  vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
    const query = new URL(String(url), "http://test").searchParams.get("q");
    return new Response(
      JSON.stringify({
        matches: query === "needle" ? [match] : [],
        truncated: false,
        warning: null,
      }),
    );
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentSearchPanel conversationId="stale-query" replaceOpen onFileSelect={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  await screen.findByRole("button", { name: "Open a.txt at line 1" });
  expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "other" } });
  const preview = screen.getByRole("button", { name: "Preview" });
  expect(preview).toBeDisabled();
  expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
  fireEvent.click(preview);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("No matches for “other”.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(screen.getByRole("searchbox")).toHaveFocus();
  expect(screen.queryByText("No matches for “other”.")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-a43546392a4186
it.skip("keeps two same-workspace searches independent while sharing authorized query data", async () => {
  const { within } = await import("@testing-library/react");
  vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
    expect(String(url)).toContain("/v1/workbench-workspaces/selected/resources/");
    return new Response(JSON.stringify({ matches: [], truncated: false, warning: null }));
  });
  const client = new QueryClient();
  const views = () => (
    <QueryClientProvider client={client}>
      <WorkbenchWorkspaceProvider value={workspace}>
        {["left-search", "right-search"].map((viewId) => (
          <div key={viewId} data-testid={viewId}>
            <ContentSearchPanel viewId={viewId} conversationId="owner" onFileSelect={vi.fn()} />
          </div>
        ))}
      </WorkbenchWorkspaceProvider>
    </QueryClientProvider>
  );
  const mounted = render(views());
  const left = within(screen.getByTestId("left-search"));
  const right = within(screen.getByTestId("right-search"));
  fireEvent.change(left.getByRole("searchbox"), { target: { value: "alpha" } });
  fireEvent.submit(left.getByRole("searchbox").closest("form")!);
  expect(await left.findByText("No matches for “alpha”.")).toBeInTheDocument();
  expect(right.getByRole("searchbox")).toHaveValue("");
  fireEvent.change(right.getByRole("searchbox"), { target: { value: "beta" } });
  fireEvent.submit(right.getByRole("searchbox").closest("form")!);
  expect(await right.findByText("No matches for “beta”.")).toBeInTheDocument();
  expect(left.getByText("No matches for “alpha”.")).toBeInTheDocument();
  mounted.unmount();
  render(views());
  expect(within(screen.getByTestId("left-search")).getByRole("searchbox")).toHaveValue("alpha");
  expect(within(screen.getByTestId("right-search")).getByRole("searchbox")).toHaveValue("beta");
  for (const query of client.getQueryCache().findAll({ queryKey: ["content-search-result"] })) {
    expect(query.queryKey[1]).toBe("workbench-workspace:selected");
    expect(query.queryKey).not.toContain("left-search");
    expect(query.queryKey).not.toContain("right-search");
  }
});

// TRIUNE-FULL-AUDIT-b856f7fff0d727
it.skip("seeds an explicit query once and focuses only when requested on mount", () => {
  const outside = document.createElement("input");
  document.body.append(outside);
  outside.focus();
  const client = new QueryClient();
  const view = (initialQuery: string, autoFocus = false, key = "restored") => (
    <QueryClientProvider client={client}>
      <ContentSearchPanel
        key={key}
        viewId={key}
        conversationId="initial-search"
        initialQuery={initialQuery}
        autoFocus={autoFocus}
        replaceOpen={!autoFocus}
        onFileSelect={vi.fn()}
      />
    </QueryClientProvider>
  );
  const mounted = render(view("seed"));
  expect(screen.getByRole("searchbox")).toHaveValue("seed");
  expect(document.activeElement).toBe(outside);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "my query" } });
  mounted.rerender(view("new default"));
  expect(screen.getByRole("searchbox")).toHaveValue("my query");
  expect(document.activeElement).toBe(outside);
  mounted.rerender(view("explicit new search", true, "new-search"));
  expect(screen.getByRole("searchbox")).toHaveValue("explicit new search");
  expect(screen.getByRole("searchbox")).toHaveFocus();
  outside.remove();
});

function embeddedPanel(
  client: QueryClient,
  embedded: Omit<
    NonNullable<React.ComponentProps<typeof ContentSearchPanel>["embedded"]>,
    "modeControl"
  >,
  scope = "src",
) {
  return (
    <QueryClientProvider client={client}>
      <WorkbenchWorkspaceProvider value={workspace}>
        <ContentSearchPanel
          conversationId="embedded-owner"
          scope={scope}
          onFileSelect={vi.fn()}
          embedded={{ ...embedded, modeControl: <button type="button">Find files by name</button> }}
        />
      </WorkbenchWorkspaceProvider>
    </QueryClientProvider>
  );
}

function submitFind() {
  fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
}

it("posts exact changed paths relative to a pinned folder alongside existing match options", async () => {
  const match = {
    id: "changed",
    path: "src/lib/a [1].ts",
    relative_path: "lib/a [1].ts",
    line: 2,
    column: 3,
    text: "needle",
    match_start: 0,
    match_end: 6,
  };
  vi.mocked(authenticatedFetch).mockImplementation(async () =>
    Response.json({ matches: [match], truncated: false, warning: null }),
  );
  const client = new QueryClient();
  const embedded = {
    active: true,
    comparisonKey: "merge-base",
    changedPaths: [
      "src/./lib//a [1].ts",
      "src/lib/a [1].ts",
      "src-other/sibling.ts",
      "outside.ts",
      "src/../other.ts",
      "/selected/src/absolute.ts",
    ],
  };
  const { rerender } = render(embeddedPanel(client, embedded));
  const find = screen.getByRole("searchbox");
  expect(
    screen.getByRole("button", { name: "Find files by name" }).compareDocumentPosition(find),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.queryByRole("textbox", { name: "Replace with" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  expect(screen.getByRole("textbox", { name: "Replace with" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Filter files" }));
  fireEvent.change(screen.getByLabelText("Search folder"), { target: { value: "/selected/src" } });
  rerender(embeddedPanel(client, embedded, "tests"));
  expect(screen.getByLabelText("Search folder")).toHaveValue("/selected/src");
  fireEvent.click(screen.getByRole("button", { name: "Match case" }));
  fireEvent.click(screen.getByRole("button", { name: "Match whole word" }));
  fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));
  fireEvent.click(screen.getByLabelText("Use ignore files"));
  fireEvent.change(screen.getByLabelText("Include"), { target: { value: "*.ts" } });
  fireEvent.change(screen.getByLabelText("Exclude"), { target: { value: "*.test.ts" } });
  fireEvent.change(find, { target: { value: "needl[e]" } });
  submitFind();

  expect(
    await screen.findByRole("button", { name: "Open src/lib/a [1].ts at line 2" }),
  ).toBeVisible();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  const [url, options] = vi.mocked(authenticatedFetch).mock.calls[0];
  expect(url).toBe(
    "/v1/workbench-workspaces/selected/resources/environments/default/content-search",
  );
  expect(options?.method).toBe("POST");
  expect(JSON.parse(String(options?.body))).toEqual({
    q: "needl[e]",
    path: "/selected/src",
    case_sensitive: true,
    whole_word: true,
    regex: true,
    use_ignore: false,
    include: "*.ts",
    exclude: "*.test.ts",
    changed_paths: ["lib/a [1].ts"],
  });
});

it("keeps unavailable, authoritative empty and unrestricted searches distinct", async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async () =>
    Response.json({ matches: [], truncated: false, warning: null }),
  );
  const client = new QueryClient();
  const view = (changedPaths?: readonly string[] | null) =>
    embeddedPanel(client, { active: true, changedPaths, comparisonKey: "main" });
  const { rerender } = render(view(null));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  await waitFor(() =>
    expect(getNotificationSnapshot().entries).toContainEqual(
      visibleNotice("Changed files are unavailable for this comparison.", "warning"),
    ),
  );
  expect(authenticatedFetch).not.toHaveBeenCalled();

  rerender(view([]));
  submitFind();
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
  expect(JSON.parse(String(vi.mocked(authenticatedFetch).mock.calls[0][1]?.body))).toMatchObject({
    changed_paths: [],
  });
  rerender(view());
  submitFind();
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
  const [url, options] = vi.mocked(authenticatedFetch).mock.calls[1];
  expect(url).toContain("/content-search?q=needle");
  expect(options?.method).toBeUndefined();
});

it("preserves embedded inputs while inactive and aborts the captured search", async () => {
  let finishSearch!: (result: Response) => void;
  vi.mocked(authenticatedFetch)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSearch = resolve;
        }),
    )
    .mockImplementation(async () =>
      Response.json({ matches: [], truncated: false, warning: null }),
    );
  const client = new QueryClient();
  const view = (active: boolean) => embeddedPanel(client, { active, changedPaths: ["src/a"] });
  const { rerender } = render(view(true));
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "thread" } });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal;
  rerender(view(false));
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(signal?.aborted).toBe(true);
  await act(async () => finishSearch(Response.json({ matches: [], warning: "Old response" })));
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  rerender(view(true));
  expect(screen.getByRole("searchbox")).toHaveValue("needle");
  expect(screen.getByLabelText("Replace with")).toHaveValue("thread");
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
  expect(screen.queryByText("Old response")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-e2e29e2e6661cb
it.skip("keeps the replace preview and selected matches when returning to the same embedded search", async () => {
  const first = {
    id: "first",
    path: "src/a",
    relative_path: "a",
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    sha256: "snapshot",
  };
  const second = { ...first, id: "second", line: 2 };
  let searchCount = 0;
  const applies: unknown[] = [];
  vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
    if (String(url).endsWith("content-search")) {
      searchCount++;
      return Response.json({ matches: [first, second] });
    }
    const body = JSON.parse(String(options?.body));
    if (body.action === "preview")
      return Response.json({
        previews: [{ id: first.id, path: "a", line: 1, before: "needle", after: "thread" }],
      });
    expect(body.action).toBe("apply");
    applies.push(body);
    return Response.json({ applied: ["a"], matches: 1 });
  });
  const client = new QueryClient();
  const view = (active: boolean) => embeddedPanel(client, { active, changedPaths: ["src/a"] });
  const { rerender } = render(view(true));
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "thread" } });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select src/a line 2 column 1" }));
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(await screen.findByText("thread")).toBeVisible();
  rerender(view(false));
  expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();

  rerender(view(true));
  await waitFor(() => expect(searchCount).toBe(2));
  expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("checkbox", { name: "Select src/a line 1 column 1" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Select src/a line 2 column 1" })).not.toBeChecked();
  expect(await screen.findByText("thread")).toBeVisible();
  const replace = screen.getByRole("button", { name: /^Replace$/ });
  await waitFor(() => expect(replace).toBeEnabled());
  fireEvent.click(replace);
  await waitFor(() => expect(applies).toEqual([expect.objectContaining({ matches: [first] })]));
});

it("keeps excluded matches out of a replacement after refreshing the same search", async () => {
  const match = (path: string) => ({
    id: path,
    path: `src/${path}`,
    relative_path: path,
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    sha256: "snapshot",
  });
  const [a, b, c] = ["a", "b", "c"].map(match);
  let matches = [a, b];
  const apply = vi.fn();
  vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
    if (String(url).endsWith("content-search")) return Response.json({ matches });
    const body = JSON.parse(String(options?.body));
    apply(body.matches);
    return Response.json({ applied: ["b", "c"], matches: 2 });
  });
  render(
    embeddedPanel(new QueryClient(), { active: true, changedPaths: ["src/a", "src/b", "src/c"] }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  const excluded = await screen.findByRole("checkbox", { name: "Select src/a line 1 column 1" });
  fireEvent.click(excluded);
  matches = [a, b, c];
  submitFind();
  expect(
    await screen.findByRole("checkbox", { name: "Select src/c line 1 column 1" }),
  ).toBeChecked();
  expect(excluded).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: /^Replace$/ }));
  await waitFor(() => expect(apply).toHaveBeenCalledWith([b, c]));
});

it("discards a late preview and never applies old matches after a comparison change", async () => {
  const match = {
    id: "old",
    path: "src/a",
    relative_path: "a",
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    sha256: "old-snapshot",
  };
  let finishPreview!: (result: Response) => void;
  let searches = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith("content-search"))
      return Response.json({ matches: searches++ === 0 ? [match] : [] });
    expect(body.action).toBe("preview");
    return new Promise((resolve) => {
      finishPreview = resolve;
    });
  });
  const client = new QueryClient();
  const view = (comparisonKey: string, changedPaths: string[]) =>
    embeddedPanel(client, { active: true, comparisonKey, changedPaths });
  const { rerender } = render(view("old", ["src/a"]));
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  await screen.findByRole("button", { name: "Open src/a at line 1" });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await waitFor(() => expect(finishPreview).toBeDefined());
  const previewSignal = vi.mocked(authenticatedFetch).mock.calls[1][1]?.signal;
  rerender(view("new", ["src/a"]));
  expect(previewSignal?.aborted).toBe(true);
  const replace = screen.getByRole("button", { name: /^Replace$/ });
  expect(replace).toBeDisabled();
  fireEvent.click(replace);
  expect(screen.queryByRole("button", { name: "Open src/a at line 1" })).not.toBeInTheDocument();
  await act(async () =>
    finishPreview(
      Response.json({
        previews: [{ id: "old", path: "a", line: 1, before: "needle", after: "obsolete" }],
      }),
    ),
  );
  expect(await screen.findByText("No matches for “needle”.")).toBeVisible();
  expect(screen.queryByText("obsolete")).not.toBeInTheDocument();
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
});

it("keeps the original undo path when an embedded apply completes after the scope changes", async () => {
  const match = {
    id: "original",
    path: "src/a",
    relative_path: "a",
    line: 1,
    column: 1,
    text: "needle",
    match_start: 0,
    match_end: 6,
    sha256: "captured-hash",
  };
  let finishApply!: (result: Response) => void;
  vi.mocked(authenticatedFetch).mockImplementation(async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith("content-search"))
      return Response.json({ matches: body.path === "src" ? [match] : [] });
    if (body.action === "apply")
      return new Promise((resolve) => {
        finishApply = resolve;
      });
    expect(body).toMatchObject({ action: "undo", path: "src", undo_id: "original-undo" });
    return Response.json({ restored: ["a"] });
  });
  const client = new QueryClient();
  const view = (scope: string) =>
    embeddedPanel(client, { active: true, changedPaths: ["src/a"] }, scope);
  const { rerender } = render(view("src"));
  fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
  submitFind();
  await screen.findByRole("button", { name: "Open src/a at line 1" });
  fireEvent.click(screen.getByRole("button", { name: /^Replace$/ }));
  await waitFor(() => expect(finishApply).toBeDefined());
  expect(JSON.parse(String(vi.mocked(authenticatedFetch).mock.calls[1][1]?.body))).toMatchObject({
    action: "apply",
    path: "src",
    matches: [match],
  });
  rerender(view("tests"));
  await act(async () =>
    finishApply(
      Response.json({
        matches: 1,
        applied: ["a"],
        undo_id: "original-undo",
      }),
    ),
  );
  const undo = await screen.findByRole("button", { name: "Undo replacement" });
  expect(getNotificationSnapshot().entries).not.toContainEqual(
    visibleNotice("Replaced 1 match in 1 file.", "info"),
  );
  fireEvent.click(undo);
  await waitFor(() =>
    expect(getNotificationSnapshot().entries).toContainEqual(
      visibleNotice("Restored 1 file.", "info"),
    ),
  );
  expect(
    vi
      .mocked(authenticatedFetch)
      .mock.calls.slice(2)
      .filter(([url]) => String(url).endsWith("content-search"))
      .every(([, options]) => JSON.parse(String(options?.body)).path === "tests"),
  ).toBe(true);
});

it.each([
  {
    response: () => Response.json({ detail: "Content search timed out." }, { status: 504 }),
    error: "Content search timed out.",
  },
  {
    response: () => Response.json({ matches: [{ path: "src/other", relative_path: "other" }] }),
    error: "Content search is unavailable. The host returned an invalid result.",
  },
])(
  "reports restricted search failure without falling back to GET: $error",
  async ({ response, error }) => {
    vi.mocked(authenticatedFetch).mockImplementation(async () => response());
    render(embeddedPanel(new QueryClient(), { active: true, changedPaths: ["src/a"] }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
    submitFind();
    await waitFor(() =>
      expect(getNotificationSnapshot().entries).toContainEqual(visibleNotice(error, "warning")),
    );
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.method).toBe("POST");
  },
);
