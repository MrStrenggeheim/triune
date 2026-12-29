// Modified for Triune.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { registerWorkspaceRootBounce } = require("../src/workspace-root-bounce");

class FakeWebContents extends EventEmitter {
  constructor(url = "") {
    super();
    this.url = url;
    this.loads = [];
  }

  getURL() {
    return this.url;
  }

  async loadURL(url) {
    this.loads.push(url);
    this.url = url;
  }
}

describe("registerWorkspaceRootBounce", () => {
  // TRIUNE-FULL-AUDIT-ddcb7d56ef2e79
  it.skip("redirects a completed workspace-root navigation to /triune", () => {
    const webContents = new FakeWebContents();
    registerWorkspaceRootBounce(webContents, () => "https://ws.cloud.databricks.com");

    webContents.emit("did-navigate", {}, "https://ws.cloud.databricks.com/?o=123#page");

    assert.deepEqual(webContents.loads, ["https://ws.cloud.databricks.com/triune?o=123#page"]);
  });

  // TRIUNE-FULL-AUDIT-5b7ef86f0134ea
  it.skip("redirects main-frame in-page navigation but ignores subframes", () => {
    const webContents = new FakeWebContents();
    registerWorkspaceRootBounce(webContents, () => "https://ws.azuredatabricks.net");

    webContents.emit("did-navigate-in-page", {}, "https://ws.azuredatabricks.net/", false);
    webContents.emit("did-navigate-in-page", {}, "https://ws.azuredatabricks.net/", true);

    assert.deepEqual(webContents.loads, ["https://ws.azuredatabricks.net/triune"]);
  });

  // TRIUNE-FULL-AUDIT-c1a83d7d4c4bb1
  it.skip("does not redirect foreign origins or non-workspace hosts", () => {
    const webContents = new FakeWebContents();
    registerWorkspaceRootBounce(webContents, () => "https://ws.cloud.databricks.com");

    webContents.emit("did-navigate", {}, "https://other.cloud.databricks.com/");
    webContents.emit("did-navigate", {}, "https://example.com/");

    assert.deepEqual(webContents.loads, []);
  });

  // TRIUNE-FULL-AUDIT-68db9d25212c03
  it.skip("caps redirects until a pinned non-root page finishes", () => {
    const origin = "https://ws.cloud.databricks.com";
    const webContents = new FakeWebContents();
    registerWorkspaceRootBounce(webContents, () => origin);

    webContents.emit("did-navigate", {}, `${origin}/`);
    webContents.emit("did-navigate", {}, `${origin}/`);
    assert.deepEqual(webContents.loads, [`${origin}/triune`]);

    webContents.url = `${origin}/triune`;
    webContents.emit("did-finish-load");
    webContents.emit("did-navigate", {}, `${origin}/`);
    assert.deepEqual(webContents.loads, [`${origin}/triune`, `${origin}/triune`]);
  });
});
