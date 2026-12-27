// Modified for Triune.
// Unit tests for `scheduledTasksApi.ts` — happy-path requests with a mocked
// `fetch`, snake↔camel conversion at the boundary, the optional-field omission
// rules on create/update, and the typed error path.
//
// Mirrors the `sessionsApi.test.ts` pattern: one fetchMock per test,
// vi.stubGlobal/unstubAllGlobals around it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ScheduledTaskApiError,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTaskRuns,
  listScheduledTasks,
  runScheduledTaskNow,
  updateScheduledTask,
} from "./scheduledTasksApi";

function mockResponse(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

const TASK_WIRE = {
  id: "st_1",
  name: "Nightly triage",
  prompt: "Triage new issues",
  rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
  owner_user_id: "alice",
  agent_id: "ag_1",
  timezone: "America/New_York",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_100,
  model_override: null,
  reasoning_effort: null,
  workspace: null,
  host_id: null,
  execution_target: "connected_host",
  state: "active",
  last_run_at: null,
  last_run_conversation_id: null,
};

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps a manual retry on one key and saves the task's execution choices", async () => {
  fetchMock.mockResolvedValue(
    mockResponse({ ...TASK_WIRE, project_id: "p1", catch_up_seconds: 3600 }),
  );
  const task = await updateScheduledTask("st_1", { projectId: "p1", catchUpSeconds: 3600 });
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    project_id: "p1",
    catch_up_seconds: 3600,
  });
  expect(task).toMatchObject({ projectId: "p1", catchUpSeconds: 3600 });
  await runScheduledTaskNow("st_1", "same");
  await runScheduledTaskNow("st_1", "same");
  await runScheduledTaskNow("st_1");
  const keys = fetchMock.mock.calls
    .slice(1)
    .map(([, init]) => new Headers(init.headers).get("Idempotency-Key"));
  expect(keys.slice(0, 2)).toEqual(["same", "same"]);
  expect(keys[2]).toBeTruthy();
  expect(keys[2]).not.toBe("same");
});

it("round-trips sparse task overrides, including resets, without storing confirmation", async () => {
  const overrides = {
    harness: "codex-native",
    account: "identity-7",
    model: "gpt-5.5",
    effort: "high",
    speed: "priority",
    approval: "full-access",
  } as const;
  fetchMock.mockResolvedValueOnce(mockResponse({ ...TASK_WIRE, execution_overrides: overrides }));
  const task = await createScheduledTask({
    name: TASK_WIRE.name,
    prompt: TASK_WIRE.prompt,
    rrule: TASK_WIRE.rrule,
    agentId: TASK_WIRE.agent_id,
    executionOverrides: overrides,
    confirmBroaderPermissions: true,
    permissionRevision: "a".repeat(64),
  });
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
    execution_overrides: overrides,
    confirm_broader_permissions: true,
    permission_revision: "a".repeat(64),
  });
  expect(task.executionOverrides).toEqual(overrides);
  expect(task).not.toHaveProperty("confirmBroaderPermissions");
  expect(task).not.toHaveProperty("permissionRevision");
});

describe("unattended permission challenges", () => {
  const review = {
    revision: "a".repeat(64),
    agent: "Reviewer",
    agent_version: 2,
    harness: "codex-native",
    approval: "full-access",
    account: "Studio",
    execution_target: "connected_host",
    host_id: "host_1",
    workspace: "/repo",
    additional_workspace_roots: ["/shared"],
  };
  it.each([
    { kind: "missing", received: undefined, expected: undefined },
    { kind: "incomplete", received: { revision: review.revision }, expected: undefined },
    { kind: "complete", received: review, expected: review },
  ])("handles a $kind challenge without retrying", async ({ received, expected }) => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        {
          error: { code: "permission_confirmation_required", message: "Review", review: received },
        },
        { ok: false, status: 409 },
      ),
    );
    await expect(updateScheduledTask("st_1", { executionOverrides: {} })).rejects.toMatchObject({
      code: "permission_confirmation_required",
      review: expected,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it.each([{ account: null }, {}])("sends the reset choices %j as they are", async (reset) => {
  fetchMock.mockResolvedValueOnce(mockResponse({ ...TASK_WIRE, execution_overrides: reset }));
  await updateScheduledTask(TASK_WIRE.id, { executionOverrides: reset });
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ execution_overrides: reset });
});

describe("listScheduledTasks", () => {
  it("GETs /v1/scheduled-tasks and camelCases the rows", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ scheduled_tasks: [TASK_WIRE] }));
    const tasks = await listScheduledTasks();
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/scheduled-tasks");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: "st_1",
      name: "Nightly triage",
      ownerUserId: "alice",
      agentId: "ag_1",
      timezone: "America/New_York",
      state: "active",
      hostId: null,
      workspace: null,
    });
  });

  // TRIUNE-FULL-AUDIT-25b4b38d895ef2
  it.skip("returns [] when the server omits the key", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}));
    await expect(listScheduledTasks()).resolves.toEqual([]);
  });
});

describe("getScheduledTask", () => {
  // TRIUNE-FULL-AUDIT-81ce83cc58fb51
  it.skip("GETs /v1/scheduled-tasks/{id} and encodes the id", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(TASK_WIRE));
    const task = await getScheduledTask("st 1");
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/scheduled-tasks/st%201");
    expect(task.id).toBe("st_1");
  });
});

describe("listScheduledTaskRuns", () => {
  it("GETs the runs subpath and camelCases run rows", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        runs: [
          {
            id: "run_1",
            scheduled_task_id: "st_1",
            status: "succeeded",
            scheduled_at: 1_700_000_000,
            conversation_id: "conv_1",
            fired_at: 1_700_000_005,
            finished_at: 1_700_000_050,
            error_code: null,
          },
        ],
      }),
    );
    const runs = await listScheduledTaskRuns("st_1");
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/scheduled-tasks/st_1/runs");
    expect(runs[0]).toMatchObject({
      id: "run_1",
      scheduledTaskId: "st_1",
      status: "succeeded",
      conversationId: "conv_1",
      firedAt: 1_700_000_005,
      finishedAt: 1_700_000_050,
      errorCode: null,
    });
  });
});

describe("createScheduledTask", () => {
  // TRIUNE-FULL-AUDIT-3ccc1f4cb0338a
  it.skip("POSTs required fields and omits unset optionals", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(TASK_WIRE));
    await createScheduledTask({
      name: "Nightly triage",
      prompt: "Triage new issues",
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      agentId: "ag_1",
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/v1/scheduled-tasks");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      name: "Nightly triage",
      prompt: "Triage new issues",
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      agent_id: "ag_1",
    });
    // Optional keys must be absent, not null.
    expect(body).not.toHaveProperty("host_id");
    expect(body).not.toHaveProperty("workspace");
    expect(body).not.toHaveProperty("timezone");
  });

  // TRIUNE-FULL-AUDIT-9e72ead37479a4
  it.skip("includes the host/workspace pair and timezone when provided", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(TASK_WIRE));
    await createScheduledTask({
      name: "n",
      prompt: "p",
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      agentId: "ag_1",
      timezone: "UTC",
      hostId: "host_1",
      workspace: "/home/me/repo",
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.timezone).toBe("UTC");
    expect(body.host_id).toBe("host_1");
    expect(body.workspace).toBe("/home/me/repo");
  });
});

describe("updateScheduledTask", () => {
  // TRIUNE-FULL-AUDIT-63632b82f5a024
  it.skip("PATCHes only the fields present in the input", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ ...TASK_WIRE, state: "paused" }));
    const updated = await updateScheduledTask("st_1", { state: "paused" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/v1/scheduled-tasks/st_1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ state: "paused" });
    expect(updated.state).toBe("paused");
  });
});

describe("deleteScheduledTask", () => {
  // TRIUNE-FULL-AUDIT-228e115cf09812
  it.skip("DELETEs /v1/scheduled-tasks/{id}", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true, id: "st_1" }));
    await deleteScheduledTask("st_1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/v1/scheduled-tasks/st_1");
    expect(init.method).toBe("DELETE");
  });
});

describe("error path", () => {
  it("throws a ScheduledTaskApiError carrying the server code + message", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        { error: { code: "invalid_input", message: "invalid rrule: fires only once" } },
        { ok: false, status: 400 },
      ),
    );
    await expect(
      createScheduledTask({ name: "n", prompt: "p", rrule: "bad", agentId: "ag_1" }),
    ).rejects.toMatchObject({
      name: "ScheduledTaskApiError",
      status: 400,
      code: "invalid_input",
      message: "invalid rrule: fires only once",
    });
  });

  it("falls back to the status line on a non-error-shaped body", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse("nope", { ok: false, status: 500 }));
    const err = await listScheduledTasks().catch((e) => e);
    expect(err).toBeInstanceOf(ScheduledTaskApiError);
    expect(err.status).toBe(500);
    expect(err.code).toBeNull();
  });
});
