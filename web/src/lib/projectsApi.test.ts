// Modified for Triune.
// Unit tests for `projectsApi.ts` — the `/v1/projects` first-class CRUD
// client. Happy-path requests with a mocked `fetch`, plus error-path coverage
// that surfaces the server's structured `{error: {message}}` shape.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProject,
  archiveProject,
  deleteProject,
  getProject,
  listProjects,
  renameProject,
  updateProjectConfig,
} from "./projectsApi";

describe("archiveProject", () => {
  // TRIUNE-FULL-AUDIT-fa7e934a759ddf
  it.skip.each([true, false])(
    "sets archive state to %s without altering project configuration",
    async (archived) => {
      const project = {
        id: "project-1",
        name: "Research",
        archived,
        config: { workspace: "/repo" },
      };
      fetchMock.mockResolvedValueOnce(mockResponse(project));
      expect(await archiveProject("project-1", archived)).toEqual(project);
      expect(fetchMock).toHaveBeenCalledWith(
        "/v1/projects/project-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ archived }),
        }),
      );
    },
  );
});

function mockResponse(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listProjects", () => {
  // TRIUNE-FULL-AUDIT-d4d985dec5049e
  it.skip("can include archived projects for history and restoration", async () => {
    const project = { id: "old", name: "Old", archived: true };
    fetchMock.mockResolvedValueOnce(mockResponse({ object: "list", data: [project] }));
    expect(await listProjects(true)).toEqual([project]);
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/projects?include_archived=true");
  });
  // TRIUNE-FULL-AUDIT-2538e9b39e1e77
  it.skip("GETs /v1/projects and returns the data array", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ object: "list", data: [{ id: "p_1", name: "A" }] }),
    );
    const result = await listProjects();
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/projects");
    expect(result).toEqual([{ id: "p_1", name: "A" }]);
  });
});

describe("createProject", () => {
  // TRIUNE-FULL-AUDIT-ae85edaea4a5a4
  it.skip("POSTs the name and returns the project", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "p_1", name: "New" }));
    const result = await createProject("New");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/projects");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ name: "New" });
    expect(result.id).toBe("p_1");
  });

  // TRIUNE-FULL-AUDIT-77ad6b9e6b6cc5
  it.skip("surfaces the server error message on a duplicate name (409)", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        { error: { message: "A project named 'New' already exists" } },
        {
          ok: false,
          status: 409,
        },
      ),
    );
    await expect(createProject("New")).rejects.toThrow("already exists");
  });

  // TRIUNE-FULL-AUDIT-af11a9e52cd951
  it.skip("includes config in the body when provided", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "p_1", name: "New" }));
    await createProject("New", { host_id: "h1", agent_id: "ag_1" });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      name: "New",
      config: { host_id: "h1", agent_id: "ag_1" },
    });
  });
});

describe("getProject", () => {
  // TRIUNE-FULL-AUDIT-61858d98d07114
  it.skip("preserves the HTTP status so callers can distinguish deleted projects from outages", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        { error: { code: "not_found", message: "Project not found" } },
        { ok: false, status: 404 },
      ),
    );
    await expect(getProject("deleted")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      message: "Project not found",
    });
  });

  // TRIUNE-FULL-AUDIT-9b27f60bb09cfd
  it.skip("GETs /v1/projects/{id} and returns the project with config", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ id: "p_1", name: "A", config: { workspace: "/w" } }),
    );
    const result = await getProject("p_1");
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/projects/p_1");
    expect(result.config).toEqual({ workspace: "/w" });
  });
});

describe("updateProjectConfig", () => {
  // TRIUNE-FULL-AUDIT-5a14cb3aada4ff
  it.skip("PATCHes only the config field (url-encoded id)", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ id: "p a", name: "A", config: { agent_id: "ag_1" } }),
    );
    await updateProjectConfig("p a", { agent_id: "ag_1" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/projects/p%20a");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ config: { agent_id: "ag_1" } });
  });

  // TRIUNE-FULL-AUDIT-1977071ee199bd
  it.skip("sends config:{} to clear stored defaults", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "p_1", name: "A", config: {} }));
    await updateProjectConfig("p_1", {});
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ config: {} });
  });
});

describe("renameProject", () => {
  // TRIUNE-FULL-AUDIT-04cbcbdbd5b4f6
  it.skip("PATCHes /v1/projects/{id} with the new name (url-encoded id)", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "p a", name: "Renamed" }));
    await renameProject("p a", "Renamed");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/projects/p%20a");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Renamed" });
  });
});

describe("deleteProject", () => {
  // TRIUNE-FULL-AUDIT-dc32e682e0be4e
  it.skip("DELETEs /v1/projects/{id}", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));
    await deleteProject("p_1");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/projects/p_1");
    expect(init.method).toBe("DELETE");
  });

  // TRIUNE-FULL-AUDIT-4d661c40c0e5e3
  it.skip("throws on non-2xx", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 404 }));
    await expect(deleteProject("missing")).rejects.toThrow();
  });
});
