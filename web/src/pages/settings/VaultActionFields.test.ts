import { expect, it } from "vitest";
import { exactWriteAllowed, commandProblem, type VaultCommands } from "@/lib/vaultCommands";
import type { VaultEntry } from "@/lib/vault";
import { actionDraft, buildOperation } from "./VaultActionFields";

const item: VaultEntry = {
  id: "key",
  kind: "apiKey",
  name: "Example",
  secret: "synthetic-fake-value",
  username: "",
  updatedAt: 1,
  usage: [],
  url: "https://example.test/items",
  notes: "",
};
const catalog: VaultCommands = {
  available: true,
  commands: [],
  requests: [],
  sessions: [],
  schedules: [],
  cli: [
    {
      id: "label",
      version: "one",
      title: "Label issue",
      host: "api.example.test",
      risk: "write",
      program: "/bin/demo",
      argv: ["--issue", "{number}"],
      credential: "stdin",
      fields: [],
      parameters: [{ name: "number", type: "integer" }],
    },
  ],
};

it("keeps agent-supplied values separate from fixed JSON and never preapproves an HTTP write", () => {
  const draft = actionDraft(item.url);
  draft.method = "PATCH";
  draft.body = '{"destination":"team"}';
  draft.inputs = [{ id: "field", name: "issue", type: "integer", choices: "" }];
  const { operation, problem } = buildOperation(draft, item);
  expect(problem).toBeUndefined();
  expect(operation).toMatchObject({
    method: "PATCH",
    target: item.url,
    body: { destination: "team" },
    parameters: { issue: { type: "integer" } },
  });
  expect(exactWriteAllowed(operation)).toBe(false);
  draft.inputs[0].name = "destination";
  expect(buildOperation(draft, item).problem).toBeTruthy();
  draft.inputs = [];
  draft.body = '{"nested":{"password":"private"}}';
  expect(buildOperation(draft, item).problem).toBeTruthy();
  draft.body = JSON.stringify({ note: item.secret });
  expect(commandProblem(item, "Example", buildOperation(draft, item).operation)).toBeTruthy();
});

it("limits repeat permissions to fixed arguments and the approved CLI version", () => {
  const draft = actionDraft("label");
  draft.kind = "cli";
  draft.cliVersion = "one";
  draft.values = { number: "42" };
  const fixed = buildOperation(draft, item, catalog);
  expect(fixed.operation.arguments).toEqual({ number: 42 });
  expect(exactWriteAllowed(fixed.operation, catalog)).toBe(true);
  expect(exactWriteAllowed({ ...fixed.operation, definition: "new" }, catalog)).toBe(false);
  draft.variable = ["number"];
  const dynamic = buildOperation(draft, item, catalog);
  expect(dynamic.operation.arguments).toEqual({});
  expect(dynamic.operation.parameters).toEqual({ number: { type: "integer" } });
  expect(exactWriteAllowed(dynamic.operation, catalog)).toBe(false);
  const payment: VaultCommands = { ...catalog, cli: [{ ...catalog.cli[0], risk: "payment" }] };
  expect(exactWriteAllowed(fixed.operation, payment)).toBe(false);
});
