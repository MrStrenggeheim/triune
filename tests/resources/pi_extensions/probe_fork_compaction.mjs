// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
// Usage: node probe_fork_compaction.mjs /path/to/pi-coding-agent <empty-scratch-directory>
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [packageDir, scratchDir] = process.argv.slice(2);
assert(packageDir && scratchDir);
const scratch = path.resolve(scratchDir);
assert.equal((await fs.readdir(scratch)).length, 0);
const workspace = path.join(scratch, "workspace");
const agentDir = path.join(scratch, "agent");
await Promise.all([fs.mkdir(workspace), fs.mkdir(agentDir)]);
const root = path.resolve(packageDir);
process.chdir(workspace);
process.env.HOME = scratch;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const manifest = JSON.parse(
  await fs.readFile(path.join(root, "package.json"), "utf8"),
);
const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} = await import(pathToFileURL(path.join(root, "dist/index.js")).href);

const modelRuntime = await ModelRuntime.create({
  authPath: path.join(agentDir, "auth.json"),
  modelsPath: path.join(agentDir, "models.json"),
});
const model = modelRuntime.getModel("anthropic", "claude-sonnet-4-5");
assert(model);
const modelKey = `${model.provider}/${model.id}`;
const compaction = { enabled: true, reserveTokens: 1999, keepRecentTokens: 16 };
await fs.writeFile(
  path.join(agentDir, "settings.json"),
  JSON.stringify({ compaction }),
);
const settingsManager = SettingsManager.create(workspace, agentDir);
const sessionDir = path.join(scratch, "sessions");
const sessionManager = SessionManager.create(workspace, sessionDir);
let context;
const before = [];
const after = [];
const summary = "Identical synthetic summary";
const extension = (pi) => {
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
  });
  pi.on("session_before_compact", (event) => {
    const { branchEntries, preparation } = event;
    before.push({
      branchTail: branchEntries.at(-1)?.id,
      eventKeys: Object.keys(event).sort(),
      settings: preparation.settings,
    });
    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      },
    };
  });
  pi.on("session_compact", (event, ctx) => {
    after.push({
      eventEntry: event.compactionEntry.id,
      activeLeaf: ctx.sessionManager.getLeafId(),
    });
  });
};
const resourceLoader = new DefaultResourceLoader({
  cwd: workspace,
  agentDir,
  settingsManager,
  extensionFactories: [extension],
  noSkills: true,
  noPromptTemplates: true,
  noContextFiles: true,
  disabledBuiltinExtensions: ["mcp"],
});
await resourceLoader.reload();

function appendTurns(batch) {
  for (let turn = 0; turn < 4; turn++) {
    sessionManager.appendMessage({
      role: "user",
      timestamp: Date.now(),
      content: `Synthetic turn ${batch}/${turn} `.repeat(15),
    });
    sessionManager.appendMessage({
      role: "assistant",
      timestamp: Date.now(),
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "stop",
      content: [{ type: "text", text: "Synthetic answer" }],
      usage: {
        input: 400,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 410,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  }
}

appendTurns(0);
const { session } = await createAgentSession({
  cwd: workspace,
  agentDir,
  model,
  modelRuntime,
  settingsManager,
  sessionManager,
  resourceLoader,
  noTools: "all",
});
try {
  await session.bindExtensions({ mode: "tui" });
  assert(context && context.isIdle());
  settingsManager.applyOverrides({
    compaction: {
      ...compaction,
      modelOverrides: { [modelKey]: { reserveTokens: 4321 } },
    },
  });
  const contextKeys = Object.keys(context).sort();
  const usageKeys = Object.keys(context.getContextUsage() ?? {}).sort();
  const diskSettings = SettingsManager.create(
    workspace,
    agentDir,
  ).getCompactionSettings(model);
  const attempts = [];
  for (let request = 0; request < 2; request++) {
    if (request) appendTurns(request);
    const requestId = `fixture-${request}`;
    const liveLeaf = context.sessionManager.getLeafId();
    const historicalCutoff = context.sessionManager
      .getBranch()
      .find((entry) => entry.type === "message").id;
    assert.notEqual(historicalCutoff, liveLeaf);
    const result = await new Promise((resolve, reject) => {
      context.compact({
        requestId,
        throughEntryId: historicalCutoff,
        onComplete: resolve,
        onError: reject,
      });
    });
    const reopened = SessionManager.open(
      context.sessionManager.getSessionFile(),
      sessionDir,
    );
    const persisted = reopened.getLeafEntry();
    assert.equal(persisted.type, "compaction");
    assert.equal(persisted.parentId, liveLeaf);
    assert.equal(persisted.firstKeptEntryId, result.firstKeptEntryId);
    assert.equal(before[request].branchTail, liveLeaf);
    attempts.push({
      requestId,
      historicalCutoff,
      liveLeaf,
      resultKeys: Object.keys(result).sort(),
      persistedId: persisted.id,
    });
  }
  assert.equal(diskSettings.reserveTokens, 1999);
  assert.deepEqual(
    before.map(({ settings }) => settings.reserveTokens),
    [4321, 4321],
  );
  assert.notEqual(attempts[0].persistedId, attempts[1].persistedId);
  console.log(
    JSON.stringify(
      {
        version: manifest.version,
        contextKeys,
        usageKeys,
        diskSettings,
        before,
        after,
        attempts,
      },
      null,
      2,
    ),
  );
} finally {
  session.dispose();
}
