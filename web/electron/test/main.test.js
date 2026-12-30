// Modified for Triune.
// Desktop shell integration tests using the real main process module in a VM.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const fs = require("node:fs");
const os = require("node:os");
const { createRequire } = require("node:module");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

const mainSource = readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
const preloadSource = readFileSync(path.join(__dirname, "../src/preload.js"), "utf8");
const setupSource = readFileSync(path.join(__dirname, "../setup/index.html"), "utf8");

const wait = (ms = 10) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Poll until `condition` holds, failing after a bounded wait. */
async function until(condition, label, deadline = Date.now() + 1000) {
  if (condition()) return;
  if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
  await wait(2);
  await until(condition, label, deadline);
}
const urlHelpers = require("../src/url");

// Strip block comments, then line comments (leaving `://` in URLs intact).
const liveCode = mainSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function loadNavigationHarness({
  isPackaged = false,
  wizardBundled = true,
  installerBundled = true,
  platform,
  env = {},
  serverUrl = "https://host.example/ml/triune",
  savedServerUrl,
  registerFallbacks = true,
  realBrowserRegistry = false,
  loadServer = async () => {},
  loadURL = null,
  managedServers = [],
  cliPath = null,
  healthyServer = null,
  hostConnectResult = { ok: true },
  managedServerNames = {},
  manifest = {},
  notificationsSupported = false,
  oidc = {},
  acceptedSessions = new Set(),
} = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "triune-navigation-test-"));
  if (savedServerUrl) {
    fs.writeFileSync(
      path.join(userData, "settings.json"),
      JSON.stringify({ server_url: savedServerUrl }),
    );
  }
  const listeners = new Map();
  const calls = {
    loadFile: [],
    loadURL: [],
    manifests: [],
    progress: [],
    loading: [],
    reloads: 0,
    cookiesSet: [],
    hostActions: [],
    oidc: { refresh: 0, signIn: 0, signOut: 0 },
  };
  const findBars = [];
  const ipc = new Map();
  const webRequest = {};
  const jar = new Map();
  const cookies = Object.assign(new EventEmitter(), {
    get: async ({ name } = {}) => (jar.has(name) ? [jar.get(name)] : []),
    set: async (details) => {
      calls.cookiesSet.push(details);
      jar.set(details.name, {
        name: details.name,
        value: details.value,
        domain: new URL(details.url).hostname,
        path: details.path,
        secure: details.secure,
        expirationDate: details.expirationDate,
      });
    },
    remove: async (url, name) => {
      calls.cookiesRemoved = [...(calls.cookiesRemoved ?? []), [url, name]];
      jar.delete(name);
    },
  });
  const defaultSession = {
    setPermissionRequestHandler(handler) {
      this.request = handler;
    },
    setPermissionCheckHandler(handler) {
      this.check = handler;
    },
    cookies,
    webRequest: {
      onBeforeRequest: (fn) => {
        webRequest.beforeRequest = fn;
      },
      onBeforeRedirect: (fn) => {
        webRequest.beforeRedirect = fn;
      },
    },
  };
  const bannerCalls = { show: [], hide: 0 };
  const browserRegistryCalls = { setActive: [], closeAll: [] };
  const permissionPromptCalls = { show: [], dismiss: [] };
  let currentUrl = serverUrl;
  const appEvents = new Map();
  const powerMonitor = new EventEmitter();
  const webContents = {
    id: 1,
    send: (channel, data) => calls.progress.push({ channel, data }),
    stop() {},
    reload() {
      calls.reloads++;
    },
    emitWith(eventName, event, ...args) {
      for (const listener of listeners.get(eventName) ?? []) listener(event, ...args);
    },
    removeListener(eventName, listener) {
      listeners.set(
        eventName,
        (listeners.get(eventName) ?? []).filter((fn) => fn !== listener),
      );
    },
    on(eventName, listener) {
      // Multiple modules listen on the same events (navigation fallbacks,
      // away watch): keep them all, like a real emitter.
      if (!listeners.has(eventName)) listeners.set(eventName, []);
      listeners.get(eventName).push(listener);
    },
    emit(eventName, ...args) {
      for (const listener of listeners.get(eventName) ?? []) listener({}, ...args);
    },
    getURL: () => currentUrl,
    isDestroyed: () => false,
    setWindowOpenHandler: () => {},
  };
  const winListeners = new Map();
  const win = {
    webContents,
    contentView: { addChildView: () => {}, removeChildView: () => {} },
    isDestroyed: () => false,
    isMaximized: () => false,
    isMinimized: () => false,
    isFocused: () => true,
    restore: () => {},
    show: () => {},
    focus: () => {
      calls.focused = (calls.focused ?? 0) + 1;
    },
    getNormalBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }),
    getPosition: () => [0, 0],
    setPosition: () => {},
    maximize: () => {},
    on: (eventName, listener) => {
      if (!winListeners.has(eventName)) winListeners.set(eventName, []);
      winListeners.get(eventName).push(listener);
    },
    loadFile: (...args) => {
      calls.loadFile.push(args);
      currentUrl = `file://${args[0]}?${args[1]?.search ?? ""}`;
      return Promise.resolve();
    },
    loadURL: (...args) => {
      calls.loadURL.push(args);
      currentUrl = args[0];
      return (loadURL ?? loadServer)(...args);
    },
  };

  function createDesktopUpdater() {
    return {
      init() {},
      registerIpc() {},
      getConfig: () => ({ mode: "none", autoInstall: false, skippedVersion: null }),
      getStatus: () => ({ state: "idle" }),
      checkForUpdates: async () => {},
      installUpdateNow: () => false,
      quitAndInstallIfPending: () => false,
    };
  }

  const electron = {
    app: {
      isPackaged,
      getPath: () => userData,
      setName: () => {},
      setPath: () => {},
      setBadgeCount: () => true,
      requestSingleInstanceLock: () => true,
      on: (eventName, listener) => appEvents.set(eventName, listener),
      whenReady: () => ({ then: () => {} }),
      quit: () => {},
      exit: () => {},
      isReady: () => false,
      setAsDefaultProtocolClient: () => {},
      setAppUserModelId: () => {},
      getVersion: () => "test",
      focus: () => {},
    },
    BrowserWindow: Object.assign(
      function BrowserWindow(options) {
        if (options?.webPreferences?.preload?.endsWith("find_preload.js")) {
          let destroyed = false;
          const bar = Object.assign(new EventEmitter(), {
            webContents: { send: () => {} },
            isDestroyed: () => destroyed,
            close() {
              destroyed = true;
              this.emit("closed");
            },
            loadFile: async () => {},
          });
          findBars.push(bar);
          return bar;
        }
        return win;
      },
      {
        fromWebContents: (sender) => (sender === webContents ? win : null),
        getFocusedWindow: () => null,
        getAllWindows: () => [],
      },
    ),
    WebContentsView: function WebContentsView(opts) {
      return electron.createWebContentsView(opts);
    },
    Menu: {
      buildFromTemplate: (template) => ({
        template,
        getMenuItemById: (id) => {
          const find = (items) => {
            for (const item of items ?? []) {
              if (item.id === id) return item;
              const nested = Array.isArray(item.submenu) ? find(item.submenu) : null;
              if (nested) return nested;
            }
            return null;
          };
          return find(template);
        },
      }),
      setApplicationMenu: (menu) => {
        calls.appMenu = menu;
      },
      getApplicationMenu: () => calls.appMenu ?? null,
    },
    Notification: Object.assign(
      function Notification(options) {
        calls.notifications = [...(calls.notifications ?? []), options];
        const notification = new EventEmitter();
        notification.show = () => {};
        calls.lastNotification = notification;
        return notification;
      },
      { isSupported: () => notificationsSupported },
    ),
    clipboard: { writeText: () => {} },
    dialog: {},
    ipcMain: { handle: (name, fn) => ipc.set(name, fn), on: (name, fn) => ipc.set(name, fn) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false, on: () => {} },
    powerMonitor,
    screen: {},
    session: { defaultSession },
    shell: {},
    systemPreferences: {},
  };

  const localRequires = {
    "node:fs": {
      ...fs,
      existsSync: (file) =>
        file === path.join(__dirname, "../server-selector-v2/server-selector-v2.html")
          ? wizardBundled
          : fs.existsSync(file),
    },
    "./cli_install": {
      resolveInstallScript: () => (installerBundled ? "/resources/install_oss.sh" : null),
    },
    "./desktop_updater": { createDesktopUpdater },
    "./connection_loading": {
      createConnectionLoading: () => ({
        show: (_win, attempt, label) => calls.loading.push({ action: "show", attempt, label }),
        hide: (_win, attempt) => calls.loading.push({ action: "hide", attempt }),
      }),
    },
    "./update_overlay": {
      createUpdateOverlay: () => ({ ensureOverlay: () => {}, registerIpc: () => {} }),
    },
    "./localhost_cors": {
      registerLocalhostCors: () => {},
    },
    "./browserPermissionPrompt": {
      createBrowserPermissionPrompt: () => ({
        show: async (options) => {
          permissionPromptCalls.show.push(options);
          return "deny";
        },
        dismiss: (parent) => permissionPromptCalls.dismiss.push(parent),
        registerIpc() {},
      }),
    },
    "./url": {
      ...urlHelpers,
      fetchServerManifest: async (url) => {
        calls.manifests.push(url);
        return typeof manifest === "function" ? manifest(url) : manifest;
      },
      PRE_MANIFEST_BASELINE: {},
    },
    "./managed_preferences": {
      ...require("../src/managed_preferences"),
      getManagedServerUrls: () => managedServers,
      getManagedServerNames: () => managedServerNames,
    },
    "./oidc-credentials": {
      ...require("../src/oidc-credentials"),
      refreshSession: async (...args) => {
        calls.oidc.refresh++;
        if (!oidc.refresh) throw Object.assign(new Error("none"), { code: "NO_STORED_TOKEN" });
        return oidc.refresh(...args);
      },
      signInWithBrowser: async (...args) => {
        calls.oidc.signIn++;
        if (!oidc.signIn) throw new Error("unexpected browser sign-in");
        return oidc.signIn(...args);
      },
      signOut: async () => {
        calls.oidc.signOut++;
      },
      removeStoredGrant: () => false,
    },
    "./oidc-auth": {
      createOidcAuth: (options) =>
        require("../src/oidc-auth").createOidcAuth({
          ...options,
          // /v1/me accepts exactly the session tokens the test allows.
          fetchFn: async (_url, init) => ({
            status: acceptedSessions.has(init.headers.Cookie.split("=")[1]) ? 200 : 401,
          }),
        }),
    },
    "./return_banner": {
      createReturnBanner: () => ({
        ensureBanner: () => {},
        show: (bannerWin, returnUrl) => bannerCalls.show.push({ win: bannerWin, returnUrl }),
        hide: () => bannerCalls.hide++,
        registerIpc: () => {},
      }),
    },
    "./browserViewRegistry": realBrowserRegistry
      ? require("../src/browserViewRegistry")
      : {
          createBrowserViewRegistry: () => ({
            closeAll: (reason) => browserRegistryCalls.closeAll.push(reason),
            setActive: (conversationId) => browserRegistryCalls.setActive.push(conversationId),
          }),
        },
    "./browserViewBounds": realBrowserRegistry
      ? require("../src/browserViewBounds")
      : {
          createBrowserViewBoundsController: () => ({ attach: () => {}, detach: () => {} }),
        },
    "./browserIpc": { registerBrowserIpc: () => {} },
    "./session-expiry": require("../src/session-expiry"),
    "./popupPolicy": {
      decideWindowOpen: () => ({ kind: "ignore" }),
      stripCrossOriginOpenerHeaders: () => {},
      WEB_SCHEMES: new Set(),
    },
    "./triune_cli": {
      isExecutableFile: () => false,
      resolveCliPath: () => (cliPath ? { path: cliPath } : null),
      normalizeServerUrl: require("../src/triune_cli").normalizeServerUrl,
      localHostId: () => "host_test",
      getCliStatus: () => ({ installed: Boolean(cliPath) }),
      localServerHealthy: async () => healthyServer,
    },
    "./server_manager": {
      shutdown: async () => {},
      onChange: () => {},
      ensureServerAuth: async (command, url) => {
        calls.hostActions.push(["login", command, url]);
        return { ok: true };
      },
      ensureHostConnected: async (command, url) => {
        calls.hostActions.push(["host", command, url]);
        return hostConnectResult;
      },
      restartHost: async () => ({ ok: true }),
      disconnectHost: async () => ({ ok: true }),
      startLocalServer: async () => ({ ok: false }),
    },
  };

  const mainPath = path.join(__dirname, "../src/main.js");
  const mainRequire = createRequire(mainPath);
  const source =
    fs.readFileSync(mainPath, "utf8") +
    "\nmodule.exports.testApi = { buildMenu, openFindBar, signOutOfServer, createWindow, createBrowserRegistryForWindow, loadServerUrl, loadSetupPage, pinWindow, setWindowServerUrl, handleDeepLink, registerIpc, registerPermissions, registerSessionExpiryAccess, registerNavigationFallbacks, windows, SETUP_PAGE, SERVER_SELECTOR_V2_PAGE, disposeAuth: () => { oidcAuth?.dispose(); for (const watch of awayWatches.values()) watch.dispose(); }, setAwayBannerDelayMs: (ms) => { awayBannerDelayMs = ms; } };";
  const module = { exports: {} };
  const sandbox = {
    __dirname: path.dirname(mainPath),
    __filename: mainPath,
    AbortController,
    AbortSignal,
    Buffer,
    URL,
    URLSearchParams,
    clearInterval,
    clearTimeout,
    console,
    module,
    process: {
      ...process,
      platform: platform ?? process.platform,
      env: { ...process.env, TRIUNE_SERVER_SELECTOR_V2: "", ...env },
    },
    require: (specifier) => {
      if (specifier === "electron") return electron;
      if (specifier === "electron-updater") return { autoUpdater: {} };
      if (specifier in localRequires) return localRequires[specifier];
      return mainRequire(specifier);
    },
    setInterval,
    setTimeout,
  };

  vm.runInNewContext(source, sandbox, { filename: mainPath });
  const api = module.exports.testApi;
  api.windows.set(win, {
    origin: new URL(serverUrl).origin,
    serverUrl,
    ephemeral: false,
    badgeCount: 0,
    browserRegistry: { closeAll: () => {} },
  });
  if (registerFallbacks) api.registerNavigationFallbacks(win);

  return {
    api,
    calls,
    bannerCalls,
    browserRegistryCalls,
    permissionPromptCalls,
    electron,
    powerMonitor,
    ipc,
    webRequest,
    webContents,
    settingsPath: path.join(userData, "settings.json"),
    findBars,
    emit: (eventName, ...args) => webContents.emit(eventName, ...args),
    emitWindow: (eventName) => {
      for (const listener of winListeners.get(eventName) ?? []) listener();
    },
    hasListener: (eventName) => listeners.has(eventName),
    setUrl: (url) => {
      currentUrl = url;
    },
    win,
    cleanup: () => {
      api.disposeAuth();
      api.windows.clear();
      fs.rmSync(userData, { recursive: true, force: true });
    },
  };
}

describe("desktop capabilities", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    it(`exposes only available capabilities on ${platform} to the pinned origin`, async (t) => {
      const serverUrl = "https://team.example/";
      const h = loadNavigationHarness({ serverUrl, platform, cliPath: "/bin/triune" });
      t.after(h.cleanup);
      h.api.registerIpc();
      const event = { sender: h.webContents, senderFrame: { url: serverUrl } };
      const features = h.ipc.get("triune:get-desktop-features");
      assert.deepEqual({ ...features(event) }, { chromeCookieImport: platform === "darwin" });
      const identity = h.ipc.get("triune:host-get-identity");
      assert.deepEqual({ ...(await identity(event)) }, { cliInstalled: true, hostId: "host_test" });
      const foreign = { ...event, senderFrame: { url: "https://other.example/" } };
      assert.equal(features(foreign), null);
      assert.equal(await identity(foreign), null);
    });
  }

  it("prevents a cancelled preflight from opening a superseded server", async (t) => {
    const slow = "https://slow.example/";
    const next = "https://next.example/";
    let finish;
    const h = loadNavigationHarness({
      manifest: (url) =>
        url === slow
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : {},
    });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { sender: h.webContents, senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
    const connect = h.ipc.get("triune:set-server-url");
    const pending = connect(event, slow, { requestId: "first" });
    const cancel = h.ipc.get("triune:cancel-server-connection");
    assert.equal(await cancel(event, "wrong"), false);
    assert.equal(await cancel(event, "first"), true);
    await connect(event, next, { requestId: "second" });
    finish({});
    assert.equal((await pending).cancelled, true);
    assert.deepEqual(h.calls.loadURL, [[next]]);
    assert.equal(h.api.windows.get(h.win).origin, new URL(next).origin);
  });
});

describe("browser permission wiring", () => {
  it("grants fullscreen only to the pinned server's top-level page", (t) => {
    const serverUrl = "https://server.example/triune";
    const h = loadNavigationHarness({ serverUrl });
    t.after(h.cleanup);
    h.webContents.isDestroyed = () => false;
    h.api.registerPermissions();
    const ses = h.electron.session.defaultSession;
    const request = (permission, requestingUrl) => {
      let granted;
      ses.request(h.webContents, permission, (value) => (granted = value), { requestingUrl });
      return granted;
    };
    assert.equal(ses.check(h.webContents, "fullscreen", serverUrl), true);
    assert.equal(request("fullscreen", `${serverUrl}/c/session`), true);
    assert.equal(request("fullscreen", "https://foreign.example/video"), false);
    assert.equal(ses.check(h.webContents, "fullscreen", "https://foreign.example"), false);
    assert.equal(ses.check(null, "fullscreen", serverUrl), false);
    assert.equal(request("clipboard-read", serverUrl), false);
    h.setUrl("https://foreign.example");
    assert.equal(request("fullscreen", serverUrl), false);
    assert.equal(ses.check(h.webContents, "fullscreen", serverUrl), false);
  });

  it("installs isolated consent handlers before construction and only prompts for the visible pane", async () => {
    const h = loadNavigationHarness({ registerFallbacks: false, realBrowserRegistry: true });
    try {
      const sessions = new Map();
      const prompts = h.permissionPromptCalls.show;
      h.win.isVisible = () => true;
      h.win.isMinimized = () => false;
      h.electron.dialog.showMessageBox = () => assert.fail("must not use the OS alert");
      h.electron.session.fromPartition = (partition) => {
        if (!sessions.has(partition)) {
          const ses = {
            setPermissionRequestHandler: (handler) => (ses.request = handler),
            setPermissionCheckHandler: (handler) => (ses.check = handler),
            webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {}, onHeadersReceived() {} },
          };
          sessions.set(partition, ses);
        }
        return sessions.get(partition);
      };
      h.electron.createWebContentsView = function (opts) {
        const ses = sessions.get(opts.webPreferences.partition);
        assert.equal(typeof ses.request, "function");
        assert.equal(typeof ses.check, "function");
        const wc = new EventEmitter();
        let url = "about:blank";
        Object.assign(wc, {
          session: ses,
          getURL: () => url,
          isDestroyed: () => false,
          setWindowOpenHandler() {},
          loadURL: (value) => (url = value),
        });
        return { webContents: wc, setVisible() {}, setBounds() {}, getBounds: () => ({}) };
      };
      const registry = h.api.createBrowserRegistryForWindow(h.win);
      const a = registry.openOrNavigate("a", "https://login.example").entry.view.webContents;
      const b = registry.openOrNavigate("b", "https://login.example").entry.view.webContents;
      assert.notEqual(a.session, b.session);
      const check = (wc) =>
        wc.session.check(wc, "loopback-network", wc.getURL(), { isMainFrame: true });
      assert.equal(check(a), false, "detached panes cannot prompt");
      registry.setActive("a");
      registry.setSuppressed(true);
      assert.equal(check(a), false, "overlaid panes cannot prompt");
      registry.setSuppressed(false);
      assert.equal(check(b), false, "background conversations cannot prompt");
      await new Promise(setImmediate);
      assert.equal(prompts.length, 0);
      assert.equal(check(a), false);
      await new Promise(setImmediate);
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0].parent, h.win);
      assert.equal(prompts[0].origin, "https://login.example");
      assert.equal(prompts[0].reload, true);
      assert.equal(check(b), false, "Deny is shared across conversations");
      const dismissals = h.permissionPromptCalls.dismiss.length;
      registry.setSuppressed(true);
      registry.setActive("b");
      assert.equal(h.permissionPromptCalls.dismiss.length, dismissals + 2);
      assert.equal(h.electron.session.defaultSession.request, undefined);
      assert.equal(h.electron.session.defaultSession.check, undefined);
    } finally {
      h.cleanup();
    }
  });

  it("guards each agent partition's document requests through its own Chromium session", async () => {
    const h = loadNavigationHarness({ registerFallbacks: false, realBrowserRegistry: true });
    try {
      const sessions = new Map();
      const dns = { "lvh.me": "127.0.0.1", "example.com": "93.184.215.14" };
      h.electron.session.fromPartition = (partition) => {
        if (!sessions.has(partition)) {
          const ses = {
            installs: [],
            lookups: [],
            dns: { ...dns },
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
            webRequest: {
              onBeforeRequest: (filter, fn) => ses.installs.push(["request", filter, fn]),
              onBeforeSendHeaders: (filter, fn) => ses.installs.push(["sendHeaders", filter, fn]),
              onHeadersReceived: (filter, fn) => ses.installs.push(["headers", filter, fn]),
            },
            resolveHost: async (host) => {
              ses.lookups.push(host);
              return {
                endpoints: ses.dns[host] ? [{ address: ses.dns[host], family: "ipv4" }] : [],
              };
            },
            resolveProxy: async () => "DIRECT",
          };
          sessions.set(partition, ses);
        }
        return sessions.get(partition);
      };
      let nextId = 1;
      const partitions = [];
      h.electron.createWebContentsView = function (opts) {
        partitions.push(opts.webPreferences.partition);
        const wc = Object.assign(new EventEmitter(), {
          id: nextId++,
          setWindowOpenHandler() {},
          loadURL() {},
        });
        return { webContents: wc, setVisible() {}, setBounds() {}, getBounds: () => ({}) };
      };
      const registry = h.api.createBrowserRegistryForWindow(h.win);
      const agent = registry.openOrNavigate("conv", "https://example.com/", undefined, {
        agent: true,
      }).entry.view.webContents;
      registry.openOrNavigate("browser-tab:conv:t1", "https://example.com/");
      assert.equal(partitions[0], partitions[1], "a session's tabs share one partition");
      const ses = sessions.get(partitions[0]);
      assert.deepEqual(
        // main.js runs in its own vm realm, so copy its arrays before deepEqual.
        ses.installs.map(([kind, filter]) => [kind, [...filter.types]]),
        [
          ["request", ["mainFrame", "subFrame", "object"]],
          ["sendHeaders", ["mainFrame", "subFrame", "object"]],
          ["headers", ["mainFrame", "subFrame", "object"]],
        ],
        "installed once per partition, for document requests only",
      );
      // Round-trip through JSON so objects from main.js's vm realm compare.
      const decide = (kind, details, session = ses, view = agent) =>
        new Promise((resolve) => {
          const [, , fn] = session.installs.find(([k]) => k === kind);
          fn({ webContentsId: view.id, ...details }, (response) =>
            resolve(JSON.parse(JSON.stringify(response))),
          );
        });
      // Each listener forwards the registry's decision; the address and proxy
      // matrices live in the policy and registry tests.
      const next = "https://example.com/next";
      assert.deepEqual(await decide("request", { url: next }), { cancel: false });
      assert.deepEqual(await decide("request", { url: "http://lvh.me:8899/" }), { cancel: true });
      assert.deepEqual(await decide("sendHeaders", { url: next, requestHeaders: {} }), {
        requestHeaders: { "Cache-Control": "no-cache" },
      });
      assert.deepEqual(await decide("headers", { url: next, ip: "127.0.0.1" }), { cancel: true });
      ses.resolveProxy = async () => {
        throw new Error("proxy lookup failed");
      };
      assert.deepEqual(
        await decide("headers", { url: next, ip: "10.0.0.2" }),
        { cancel: true },
        "a failed check cancels",
      );
      const firstHop = await registry.checkAgentNavigation("conv", "http://lvh.me:8899/", null);
      assert.equal(firstHop.ok, false, "the IPC first hop resolves through the same session");
      const otherAgent = registry.openOrNavigate("other-conv", "https://example.com/", undefined, {
        agent: true,
      }).entry.view.webContents;
      assert.notEqual(partitions[2], partitions[0], "conversations use independent partitions");
      const otherSession = sessions.get(partitions[2]);
      assert.notEqual(otherSession, ses);
      assert.deepEqual(
        otherSession.installs.map(([kind, filter]) => [kind, [...filter.types]]),
        ses.installs.map(([kind, filter]) => [kind, [...filter.types]]),
        "each independent session receives all document hooks",
      );
      otherSession.dns["example.com"] = "127.0.0.1";
      ses.lookups.length = 0;
      otherSession.lookups.length = 0;
      assert.deepEqual(await decide("request", { url: next }, otherSession, otherAgent), {
        cancel: true,
      });
      assert.deepEqual(otherSession.lookups, ["example.com"]);
      assert.deepEqual(ses.lookups, [], "the second session never resolves through the first");
      assert.deepEqual(await decide("request", { url: next }), { cancel: false });
      assert.deepEqual(ses.lookups, ["example.com"]);
      assert.deepEqual(
        otherSession.lookups,
        ["example.com"],
        "the first session stays independent",
      );
      assert.deepEqual(
        await decide("sendHeaders", { url: next, requestHeaders: {} }, otherSession, otherAgent),
        { requestHeaders: { "Cache-Control": "no-cache" } },
      );
      assert.deepEqual(
        await decide("headers", { url: next, ip: "127.0.0.1" }, otherSession, otherAgent),
        { cancel: true },
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("setup clipboard IPC wiring", () => {
  it("exposes a narrow copy action through the setup bridge", () => {
    assert.match(
      preloadSource,
      /copyText:\s*\(text\)\s*=>\s*ipcRenderer\.invoke\("triune:copy-setup-text",\s*text\)/,
    );
  });

  it("checks the setup-page sender before writing to the clipboard", () => {
    assert.match(
      liveCode,
      /ipcMain\.handle\("triune:copy-setup-text",[\s\S]{0,200}!isSetupPageSender\(event\)[\s\S]{0,300}clipboard\.writeText\(text\)/,
    );
  });
});

describe("macOS activation wiring", () => {
  it("counts tracked shell windows instead of utility windows", () => {
    assert.match(liveCode, /app\.on\("activate"[\s\S]{0,500}windows\.size === 0/);
    assert.doesNotMatch(
      liveCode,
      /app\.on\("activate"[\s\S]{0,500}BrowserWindow\.getAllWindows\(\)\.length === 0/,
    );
  });
});

describe("managed server preference wiring", () => {
  it("exposes managed servers only through the setup-page bridge", () => {
    assert.match(
      preloadSource,
      /getManagedServers:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("triune:get-managed-servers"\)/,
    );
    assert.match(
      liveCode,
      /ipcMain\.handle\("triune:get-managed-servers"[\s\S]{0,180}!isSetupPageSender\(event\)[\s\S]{0,180}return managedServerUrls\(\)/,
    );
  });

  it("wires the onboarding connect to the page, and signs in before connecting a laptop", async (t) => {
    assert.match(
      preloadSource,
      /connectRunner:\s*\(url, runner\)\s*=>\s*ipcRenderer\.invoke\("triune:connect-runner",\s*url,\s*runner\)/,
    );
    const url = "https://team.example/tools/";
    const cliPath = "/custom/bin/triune";
    const h = loadNavigationHarness({ cliPath, managedServers: [url] });
    t.after(h.cleanup);
    h.api.registerIpc();
    const sender = { send() {}, isDestroyed: () => false };
    const event = { sender, senderFrame: { url: `file://${h.api.SERVER_SELECTOR_V2_PAGE}` } };
    const result = await h.ipc.get("triune:connect-runner")(event, url, "local");
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.hostActions, [
      ["login", cliPath, url],
      ["host", cliPath, url],
    ]);
  });

  it("exposes the onboarding runner handoff to the page", () => {
    assert.match(
      preloadSource,
      /takeOnboardingRunner:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("triune:take-onboarding-runner"\)/,
    );
  });

  it("keeps the confirmed mount through policy changes, registration, launch and forget", async (t) => {
    const preset = "https://team.example/tools/";
    const managedServers = [preset];
    const cliPath = "/test/triune";
    const h = loadNavigationHarness({ managedServers, cliPath, manifest: { manifestVersion: 1 } });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { sender: h.webContents, senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
    const connect = h.ipc.get("triune:set-server-url");
    const [selected] = h.ipc.get("triune:get-managed-servers")(event);
    managedServers[0] = "https://team.example/other";
    await h.ipc.get("triune:connect-runner")(event, selected, "local");
    managedServers.length = 0;
    await connect(event, selected);
    const manual = "https://team.example/another/";
    await connect(event, "team.example/another/");
    assert.deepEqual(h.calls.hostActions, [
      ["login", cliPath, preset],
      ["host", cliPath, preset],
    ]);
    assert.deepEqual(h.calls.manifests, [preset, manual]);
    assert.deepEqual(h.calls.loadURL, [[preset], [manual]]);
    const remaining = h.ipc.get("triune:forget-recent-server")(event, manual);
    assert.deepEqual([...remaining], [preset]);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath)).recent_servers, [preset]);
    await connect(event, remaining[0]);
    assert.deepEqual(h.calls.loadURL.at(-1), [preset]);
  });

  it("refuses ambiguous setup input without contacting or saving any server", async (t) => {
    const h = loadNavigationHarness({ cliPath: "/test/triune", manifest: { manifestVersion: 1 } });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { sender: h.webContents, senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
    const invalid = [
      "https://team.example/c/123",
      "https://team.example?o=secret",
      "https://secret@team.example",
      "https://team.example/apps#secret",
      "https://team.example/%2e%2e/app",
    ];
    const safe = (error) => !String(error).includes("secret");
    await Promise.all(
      invalid.map(async (url) => {
        assert.equal((await h.ipc.get("triune:check-server")(event, url)).status, "unreachable");
        await assert.rejects(h.ipc.get("triune:connect-runner")(event, url, "local"), safe);
        await assert.rejects(h.ipc.get("triune:set-server-url")(event, url), safe);
      }),
    );
    assert.deepEqual(h.calls.manifests, []);
    assert.deepEqual(h.calls.hostActions, []);
    assert.deepEqual(h.calls.loadURL, []);
    assert.equal(fs.existsSync(h.settingsPath), false);
  });

  it("returns managed choices in the connected-server picker", () => {
    const managed = "https://managed.example.com/";
    const h = loadNavigationHarness({
      serverUrl: "https://host.example/",
      managedServers: [managed],
      managedServerNames: { [managed]: "Team" },
    });
    try {
      h.api.registerIpc();
      fs.writeFileSync(
        h.settingsPath,
        JSON.stringify({ recent_servers: ["https://host.example/", `${managed}triune`] }),
      );
      const picker = h.ipc.get("triune:get-server-picker")({
        sender: h.webContents,
        senderFrame: { url: "https://host.example/" },
      });
      // JSON round trip: the handler's arrays come from the harness's VM realm.
      const plain = JSON.parse(JSON.stringify(picker));
      assert.deepEqual(plain.managedServers, [managed]);
      assert.deepEqual(plain.managedServerNames, { [managed]: "Team" });
      assert.deepEqual(plain.recentServers, ["https://host.example/", `${managed}triune`]);
    } finally {
      h.cleanup();
    }
  });

  it("serves managed server names to the setup page only", () => {
    const managed = "https://managed.example.com/";
    const h = loadNavigationHarness({ managedServerNames: { [managed]: "Team" } });
    try {
      h.api.registerIpc();
      const names = h.ipc.get("triune:get-managed-server-names");
      const setup = { sender: h.webContents, senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
      assert.deepEqual(JSON.parse(JSON.stringify(names(setup))), { [managed]: "Team" });
      assert.throws(
        () => names({ sender: h.webContents, senderFrame: { url: "https://host.example/" } }),
        /only available to the setup page/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("allows switching only to a recent or currently managed target", () => {
    assert.match(
      liveCode,
      /ipcMain\.handle\("triune:switch-server"[\s\S]{0,500}knownRecent[\s\S]{0,200}managedServerUrls\(\)\.includes\(url\)[\s\S]{0,150}!knownRecent\s*&&\s*!knownManaged/,
    );
  });

  it("renders organization-provided servers separately on setup", () => {
    assert.match(setupSource, /Provided by your organization/);
    assert.match(setupSource, /setup\s*\.getManagedServers\(\)/);
  });
});

describe("production developer-mode wiring (src/main.js)", () => {
  it("uses the same opt-in to enable the shell window's DevTools capability", () => {
    assert.match(liveCode, /webPreferences:\s*\{[\s\S]{0,400}devTools:\s*developerModeEnabled\(\)/);
  });
});

/** Wait until a window created by `createWindow` has issued its first load. */
async function waitForInitialLoad(harness) {
  for (let i = 0; i < 50 && harness.calls.loadURL.length === 0; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- polling the async connect.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  assert.ok(harness.calls.loadURL.length > 0, "the window never loaded its server");
}

describe("return-to-server banner wiring (src/main.js)", () => {
  it("registers the away watch against the window's current pinned origin", () => {
    assert.match(
      liveCode,
      /registerServerAwayWatch\(\s*win\.webContents,\s*\{[\s\S]{0,400}getPinnedOrigin:\s*\(\)\s*=>\s*pinnedOrigin\(win\)/,
      [
        "src/main.js no longer registers registerServerAwayWatch in createWindow (it was",
        "removed or commented out). That watch is what shows the 'return to your server?'",
        "banner when an SSO flow navigates the window away from its server and doesn't",
        "bring it back. Re-add the call (the behavior lives in src/away_banner.js and",
        "src/return_banner.js); do not delete this test.",
      ].join(" "),
    );
  });

  it("registers the banner's IPC handlers", () => {
    assert.match(liveCode, /returnBanner\.registerIpc\(\)/);
  });

  it("shows the banner after a foreign commit outlasts the delay, hides on return", async () => {
    // End-to-end through the REAL createWindow + away_banner (return_banner
    // stubbed): the regression this guards is the banner never appearing
    // because a listener wasn't wired, the pin wasn't read, or the delay
    // option never reached the watch.
    const harness = loadNavigationHarness({ registerFallbacks: false });
    harness.api.setAwayBannerDelayMs(5);
    harness.api.createWindow("https://host.example/ml/triune");
    // The window's own load (after the manifest read) lands before any SSO hop.
    await waitForInitialLoad(harness);

    // SSO navigates the window to the IdP and leaves it there.
    harness.setUrl("https://id.example/login");
    harness.emit("did-navigate", "https://id.example/login", 200, "OK");
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });

    // The window never committed an on-server page in this scenario, so the
    // offer falls back to the stored server URL.
    assert.equal(harness.bannerCalls.show.length, 1);
    assert.equal(harness.bannerCalls.show[0].win, harness.win);
    assert.equal(harness.bannerCalls.show[0].returnUrl, "https://host.example/ml/triune");

    // Coming back to the server hides the banner.
    harness.setUrl("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune", 200, "OK");
    assert.equal(harness.bannerCalls.hide, 1);
    harness.cleanup();
  });

  it("never offers a same-origin SSO gate page as the return target", async () => {
    // Regression: a proxy login page (login.html) can be served
    // on the SAME origin as the pinned server. An origin-only watch recorded
    // it as the return target, and the banner offered to "go back" to the
    // login page the user was stuck behind.
    const harness = loadNavigationHarness({ registerFallbacks: false });
    harness.api.setAwayBannerDelayMs(5);
    harness.api.createWindow("https://host.example/ml/triune");
    // The window's own load (after the manifest read) lands before any SSO hop.
    await waitForInitialLoad(harness);

    harness.setUrl("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune", 200, "OK");
    harness.setUrl("https://host.example/login.html?next_url=%2Fml%2Ftriune");
    harness.emit(
      "did-navigate",
      "https://host.example/login.html?next_url=%2Fml%2Ftriune",
      200,
      "OK",
    );
    harness.setUrl("https://id.example/login");
    harness.emit("did-navigate", "https://id.example/login", 200, "OK");
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });

    assert.equal(harness.bannerCalls.show.length, 1);
    assert.equal(harness.bannerCalls.show[0].returnUrl, "https://host.example/ml/triune");
    // Clean up the episode (hides the banner, cancels any re-arm).
    harness.setUrl("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune", 200, "OK");
    harness.cleanup();
  });

  it("does not show the banner for a quick SSO round-trip", async () => {
    const harness = loadNavigationHarness({ registerFallbacks: false });
    harness.api.setAwayBannerDelayMs(50);
    harness.api.createWindow("https://host.example/ml/triune");

    harness.setUrl("https://id.example/login");
    harness.emit("did-navigate", "https://id.example/login", 200, "OK");
    // The flow hands back to the server before the delay elapses.
    harness.setUrl("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune", 200, "OK");
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    assert.equal(harness.bannerCalls.show.length, 0);
    harness.cleanup();
  });
});

describe("server selector default", () => {
  const devUrl = "http://localhost:5174/server-selector-v2.html";

  for (const [name, options, settings, v2] of [
    ["new macOS install", {}, null, true],
    ["existing macOS profile", {}, { recent_servers: ["https://team.example.com/"] }, true],
    ["missing wizard", { wizardBundled: false }, { server_selector_v2: true }, false],
    ["missing installer", { installerBundled: false }, null, false],
    ["server presets", { managedServers: ["https://team.example.com/"] }, null, false],
    ["Linux install", { platform: "linux" }, null, false],
    ["Windows install", { platform: "win32" }, null, false],
    ["unpackaged macOS", { isPackaged: false }, null, false],
    [
      "development override",
      { isPackaged: false, env: { TRIUNE_SERVER_SELECTOR_V2: "1" } },
      null,
      true,
    ],
    ["null selector preference", {}, { server_selector_v2: null }, true],
    ["explicit V2 preference", { platform: "win32" }, { server_selector_v2: true }, true],
    ["explicit legacy preference", {}, { server_selector_v2: false }, false],
  ]) {
    it(`opens the expected selector for ${name}`, async () => {
      const h = loadNavigationHarness({
        isPackaged: true,
        platform: "darwin",
        env: { TRIUNE_SERVER_SELECTOR_V2_DEV_URL: devUrl },
        ...options,
      });
      try {
        if (settings) fs.writeFileSync(h.settingsPath, JSON.stringify(settings));
        h.api.createWindow();
        if (v2 && !h.electron.app.isPackaged) {
          await until(() => h.calls.loadURL.length > 0, "dev selector load");
          assert.equal(h.calls.loadURL[0][0], devUrl);
          assert.equal(h.calls.loadFile.length, 0);
        } else {
          await until(() => h.calls.loadFile.length > 0, "setup page load");
          assert.equal(
            h.calls.loadFile[0][0],
            v2 ? h.api.SERVER_SELECTOR_V2_PAGE : h.api.SETUP_PAGE,
          );
          assert.equal(h.calls.loadURL.length, 0);
        }
      } finally {
        h.cleanup();
      }
    });
  }

  for (const search of [
    "url=https%3A%2F%2Fteam.example.com%2F",
    "url=https%3A%2F%2Fteam.example.com%2F&error=offline",
    "ephemeral=1",
    "step=server",
  ]) {
    it(`preserves the direct URL handoff for ${search}`, async (t) => {
      const h = loadNavigationHarness({ isPackaged: true, platform: "darwin" });
      t.after(h.cleanup);
      await h.api.loadSetupPage(h.win, search);
      assert.equal(h.calls.loadFile[0][0], h.api.SETUP_PAGE);
      assert.equal(h.calls.loadFile[0][1].search, search);
    });
  }

  it("falls back to bundled V2 when the opted-in dev server is unavailable", async () => {
    const h = loadNavigationHarness({
      env: { TRIUNE_SERVER_SELECTOR_V2: "1", TRIUNE_SERVER_SELECTOR_V2_DEV_URL: devUrl },
      loadURL: async () => {
        throw new Error("Dev server unavailable");
      },
    });
    try {
      await h.api.loadSetupPage(h.win);
      assert.equal(h.calls.loadURL[0][0], devUrl);
      assert.equal(h.calls.loadFile[0][0], h.api.SERVER_SELECTOR_V2_PAGE);
    } finally {
      h.cleanup();
    }
  });

  it("offers a local Windows start only for an installed native CLI", async (t) => {
    const read = async (cliPath) => {
      const h = loadNavigationHarness({ platform: "win32", isPackaged: true, cliPath });
      t.after(h.cleanup);
      h.api.registerIpc();
      const event = { senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
      return h.ipc.get("triune:get-cli-status")(event);
    };
    assert.equal((await read(null)).localLaunchSupported, false);
    assert.equal((await read("C:\\tools\\triune.exe")).localLaunchSupported, true);
  });

  for (const server of [{ url: "http://127.0.0.1:7654", port: 7654, pid: 123 }, null]) {
    it(`returns ${server?.url ?? "no local server"} to setup without a launcher`, async (t) => {
      const h = loadNavigationHarness({
        platform: "win32",
        isPackaged: true,
        healthyServer: server,
      });
      t.after(h.cleanup);
      h.api.registerIpc();
      const event = { senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
      const status = await h.ipc.get("triune:get-cli-status")(event);
      assert.equal(status.localServerRunning, server !== null);
      assert.equal(status.localServerUrl, server?.url ?? null);
      assert.equal(status.localLaunchSupported, false);
    });
  }

  it("reports wizard assets and installer availability independently", async (t) => {
    const h = loadNavigationHarness({
      platform: "darwin",
      isPackaged: true,
      installerBundled: false,
    });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { senderFrame: { url: `file://${h.api.SETUP_PAGE}` } };
    assert.equal(h.ipc.get("triune:get-setup-capabilities")(event).v2Available, true);
    assert.equal((await h.ipc.get("triune:get-cli-status")(event)).installSupported, false);
  });

  it("persists switching to legacy and back to V2", async () => {
    const h = loadNavigationHarness({ isPackaged: true, platform: "darwin" });
    fs.writeFileSync(h.settingsPath, JSON.stringify({ server_selector_v2: true }));
    try {
      h.api.registerIpc();
      await h.api.loadSetupPage(h.win, "error=offline&ephemeral=1");
      assert.equal(h.calls.loadFile[0][0], h.api.SERVER_SELECTOR_V2_PAGE);
      assert.equal(h.calls.loadFile[0][1].search, "error=offline&ephemeral=1");
      for (const [enabled, page] of [
        [false, h.api.SETUP_PAGE],
        [true, h.api.SERVER_SELECTOR_V2_PAGE],
      ]) {
        const previousLoads = h.calls.loadFile.length;
        h.ipc.get("triune:set-server-selector-v2")(
          {
            sender: h.webContents,
            senderFrame: { url: h.webContents.getURL() },
          },
          enabled,
        );
        // oxlint-disable-next-line no-await-in-loop -- Each toggle reloads the sending page.
        await until(() => h.calls.loadFile.length > previousLoads, "selector switch");
        assert.equal(h.calls.loadFile.at(-1)[0], page);
        assert.equal(
          JSON.parse(fs.readFileSync(h.settingsPath, "utf8")).server_selector_v2,
          enabled,
        );
      }
    } finally {
      h.cleanup();
    }
  });

  it("keeps the environment override above a legacy preference", async () => {
    const h = loadNavigationHarness({
      isPackaged: true,
      env: { TRIUNE_SERVER_SELECTOR_V2: "1" },
    });
    try {
      fs.writeFileSync(h.settingsPath, JSON.stringify({ server_selector_v2: false }));
      await h.api.loadSetupPage(h.win);
      assert.equal(h.calls.loadFile[0][0], h.api.SERVER_SELECTOR_V2_PAGE);
    } finally {
      h.cleanup();
    }
  });
});

describe("navigation fallback wiring (src/main.js)", () => {
  it("rejects embedded credentials in a saved target without echoing them into setup", async (t) => {
    const savedServerUrl = "https://user:password@other.example/";
    const h = loadNavigationHarness({ isPackaged: true, platform: "darwin", savedServerUrl });
    t.after(h.cleanup);
    h.api.createWindow();
    await until(() => h.calls.loadFile.length > 0, "direct setup");
    assert.deepEqual(h.calls.manifests, []);
    assert.deepEqual(h.calls.loadURL, []);
    assert.equal(h.calls.loadFile[0][0], h.api.SETUP_PAGE);
    assert.doesNotMatch(h.calls.loadFile[0][1].search, /password/);
    h.api.registerIpc();
    assert.equal(
      h.ipc.get("triune:get-server-url")({ senderFrame: { url: h.webContents.getURL() } }),
      null,
    );
  });

  it("boots a saved server at its exact mount before choosing setup", async (t) => {
    const savedServerUrl = "https://server.example/tools/";
    const h = loadNavigationHarness({ isPackaged: true, platform: "darwin", savedServerUrl });
    t.after(h.cleanup);
    h.api.createWindow();
    await waitForInitialLoad(h);
    assert.deepEqual(h.calls.loadURL, [[savedServerUrl]]);
    assert.deepEqual(h.calls.loadFile, []);
  });

  it("registers navigation fallbacks when createWindow builds a window", async () => {
    const harness = loadNavigationHarness({ registerFallbacks: false });

    const win = harness.api.createWindow("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune/", 503, "Unavailable");
    // loadSetupPage defers its navigation a tick (see main.js loadSetupPage).
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    assert.equal(win, harness.win);
    assert.equal(harness.hasListener("did-fail-load"), true);
    assert.equal(harness.hasListener("did-navigate"), true);
    assert.equal(harness.calls.loadFile.length, 1);
    assert.equal(harness.calls.loadFile[0][0], harness.api.SETUP_PAGE);
    harness.cleanup();
  });
});

describe("browser view detach on main-frame navigation (src/main.js)", () => {
  it("detaches the embedded browser view when the shell commits a new document", () => {
    // Regression: the session-expiry watcher reloads the window onto the
    // server sign-in page. That navigation tears down the SPA renderer
    // WITHOUT BrowserPane's unmount detach, so nothing detached the native
    // WebContentsView — it kept painting over the sign-in page, and over the
    // SPA after signing back in.
    const harness = loadNavigationHarness({ registerFallbacks: false });
    harness.api.createWindow("https://host.example/ml/triune");

    harness.setUrl("https://host.example/login.html?next_url=%2Fml%2Ftriune");
    harness.emit(
      "did-navigate",
      "https://host.example/login.html?next_url=%2Fml%2Ftriune",
      200,
      "OK",
    );

    assert.deepEqual(harness.browserRegistryCalls.setActive, [null]);
    harness.cleanup();
  });

  it("detaches again when the user signs back in (each committed document)", () => {
    const harness = loadNavigationHarness({ registerFallbacks: false });
    harness.api.createWindow("https://host.example/ml/triune");

    harness.setUrl("https://host.example/login.html");
    harness.emit("did-navigate", "https://host.example/login.html", 200, "OK");
    harness.setUrl("https://host.example/ml/triune");
    harness.emit("did-navigate", "https://host.example/ml/triune", 200, "OK");

    // One detach per committed main-frame document: the login page and the
    // re-signed-in SPA. A re-mounted BrowserPane re-attaches via
    // browser-set-active, so detaching on the SPA commit is safe.
    assert.deepEqual(harness.browserRegistryCalls.setActive, [null, null]);
    harness.cleanup();
  });
});

// Wiring guards for the window-open policy (src/popupPolicy.js decides,
// main.js enforces; policy behavior is unit-tested in popupPolicy.test.js).
// Losing any of these silently reopens the chromeless-credential-window
// hole the policy exists to close.
describe("window-open policy wiring (src/main.js)", () => {
  it("routes setWindowOpenHandler decisions through decideWindowOpen as live code", () => {
    assert.match(
      liveCode,
      /setWindowOpenHandler\(\s*\(\{\s*url,\s*disposition,\s*features\s*\}\)\s*=>\s*\{[\s\S]{0,500}decideWindowOpen\(/,
      [
        "src/main.js no longer passes window.open through decideWindowOpen. Either every",
        "popup is denied (OAuth sign-in breaks) or popups open without the",
        "pinned-opener/https/allowlist conditions. Restore the dispatch.",
      ].join(" "),
    );
  });

  it("attaches the no-op popup preload and sandbox to allowed popups", () => {
    assert.match(
      liveCode,
      /preload:\s*POPUP_PRELOAD[\s\S]{0,120}sandbox:\s*true/,
      [
        "Allowed popups no longer force preload: POPUP_PRELOAD + sandbox: true, so a child",
        "window can inherit the SHELL preload's IPC bridges while showing third-party",
        "sign-in pages. Restore both overrides (see popup_preload.js).",
      ].join(" "),
    );
  });

  it("hardens created popups via did-create-window → hardenOauthPopup as live code", () => {
    assert.match(
      liveCode,
      /did-create-window[\s\S]{0,120}hardenOauthPopup\(/,
      [
        "Allowed popups no longer run through hardenOauthPopup (host-stamped title, no",
        "popups-from-popups, localhost-trust registration). Re-add the wiring.",
      ].join(" "),
    );
  });
});

// Guards for the popup ↔ localhost-trust bridge. E2E-verified failure when
// lost: Okta FastPass queries the LNA permission from inside the popup,
// gets "denied" (a popup is not a shell window), and fails closed —
// blocking sign-in for every Okta-fronted provider.
describe("OAuth popup localhost trust wiring (src/main.js)", () => {
  it("registers popups in oauthPopups inside hardenOauthPopup as live code", () => {
    assert.match(
      liveCode,
      /function hardenOauthPopup\(child\)\s*\{[\s\S]{0,120}oauthPopups\.add\(child\)/,
      [
        "hardenOauthPopup no longer registers the popup in oauthPopups, so",
        "isCurrentPopupOrigin never matches and Okta FastPass fails closed inside every",
        "sign-in popup. Restore oauthPopups.add(child) + the closed → delete cleanup.",
      ].join(" "),
    );
  });

  it("extends isLocalhostTrustedOrigin to live popup pages as live code", () => {
    assert.match(
      liveCode,
      /function isLocalhostTrustedOrigin\(origin\)\s*\{[\s\S]{0,300}isCurrentPopupOrigin\(origin\)/,
      [
        "isLocalhostTrustedOrigin no longer consults isCurrentPopupOrigin, so popup IdP",
        "pages get a denied LNA answer and Okta FastPass fails closed. Restore the check.",
      ].join(" "),
    );
  });
});

// Guard for the COOP-strip wiring. E2E-verified failure when lost: a
// COOP: same-origin sign-in hop (slack.com) severs the popup's
// window.opener, so every FIRST sign-in through such a provider fails and
// only retries succeed.
describe("OAuth popup COOP-strip wiring (src/main.js)", () => {
  it("composes popupResponseHeadersHook into the localhost-CORS registration as live code", () => {
    assert.match(
      liveCode,
      /registerLocalhostCors\(\s*session\.defaultSession,\s*isLocalhostTrustedOrigin,\s*popupResponseHeadersHook,?\s*\)/,
      [
        "registerLocalhostAccess no longer passes popupResponseHeadersHook to",
        "registerLocalhostCors (which owns the session's single onHeadersReceived),",
        "so COOP-serving sign-in pages sever window.opener and first-time OAuth",
        "sign-ins fail. Restore the third argument.",
      ].join(" "),
    );
  });

  it("scopes the strip to main-frame responses of tracked popups", () => {
    assert.match(
      liveCode,
      /function popupResponseHeadersHook\(details\)\s*\{[\s\S]{0,200}resourceType[\s\S]{0,240}isOauthPopupWebContentsId\(/,
      [
        "popupResponseHeadersHook lost its mainFrame/tracked-popup scoping — stripping",
        "COOP anywhere else disables a real isolation protection on ordinary browsing.",
        "Restore the resourceType + isOauthPopupWebContentsId guards.",
      ].join(" "),
    );
  });
});

describe("recent-server startup wiring (src/main.js)", () => {
  it("backfills a saved server only after its cold load succeeds", () => {
    assert.match(
      liveCode,
      /loadServerUrl\(win,\s*serverUrl,\s*undefined,\s*\{\s*loadUrl:\s*destination\s*\}\)\s*\.then\(\(\)\s*=>\s*\{\s*if\s*\(!ephemeral\s*&&\s*!explicit\s*&&\s*serverUrl\)[\s\S]{0,200}rememberRecentServer\(settings,\s*serverUrl\)/,
      [
        "createWindow no longer backfills a successfully loaded saved server into",
        "recent_servers. Existing installs can have server_url without recent_servers,",
        "so the setup page would show no recents after leaving that server. Keep the",
        "backfill after loadServerUrl resolves, gated away from ephemeral windows and",
        "explicit target URLs (which may include a conversation path).",
      ].join(" "),
    );
  });

  it("preserves mounted recents alongside root presets", () => {
    const h = loadNavigationHarness({ managedServers: ["https://managed.example.com/"] });
    try {
      h.api.registerIpc();
      fs.writeFileSync(
        h.settingsPath,
        JSON.stringify({
          recent_servers: [
            "https://host.example/triune",
            "https://host.example/",
            "https://managed.example.com/triune",
            "https://managed.example.com/",
          ],
        }),
      );
      const recents = h.ipc.get("triune:get-recent-servers")({
        sender: h.webContents,
        senderFrame: { url: `file://${h.api.SETUP_PAGE}` },
      });
      // JSON round trip: the handler's arrays come from the harness's VM realm.
      assert.deepEqual(
        [...recents],
        [
          "https://host.example/triune",
          "https://host.example/",
          "https://managed.example.com/triune",
        ],
      );
    } finally {
      h.cleanup();
    }
  });

  it("counts MDM presets toward the setup page's returning-user signal", () => {
    // Raw recents, NOT managed-excluded: a preset-only history is still returning.
    assert.match(
      liveCode,
      /ipcMain\.handle\("triune:get-setup-capabilities"[\s\S]{0,400}connectedBefore:\s*normalizeRecentServers\(loadSettings\(\)\.recent_servers\)\.length > 0/,
    );
  });

  it("reports the local server as running only when start-local would reuse it", () => {
    assert.match(
      liveCode,
      /ipcMain\.handle\("triune:get-cli-status"[\s\S]{0,300}Promise\.all\(\[[\s\S]{0,120}triuneCli\.localServerHealthy\(\),[\s\S]{0,600}localServerRunning:\s*localUrl !== null/,
    );
  });
});

// Guard for the deep-link path join in createWindow. A basename-less SPA path
// (/c/<id>) lives UNDER the server's configured mount (/triune), so it
// must be string-concatenated (resolveServerPath) — NOT resolved with
// `new URL(path, serverUrl)`, which would anchor against the ORIGIN and drop
// the mount, opening the wrong URL for every mounted deep link. This catches
// a "simplification" the behavior tests can't (createWindow isn't unit-tested).
describe("deep-link path join wiring (src/main.js)", () => {
  it("joins opts.path onto opts.serverUrl via resolveServerPath as live code", () => {
    assert.match(
      liveCode,
      /resolveServerPath\(serverUrl, opts\.path\)/,
      [
        "createWindow no longer joins opts.path onto opts.serverUrl via",
        "resolveServerPath. A deep link to a mounted server (origin + /triune",
        "mount) would lose the mount and 404. Restore the mount-aware join (see",
        "resolveServerPath); do not replace it with `new URL(path, serverUrl)`.",
      ].join(" "),
    );
  });

  it("stores the clean serverUrl (no conversation path) separately from loadUrl", () => {
    // The window's server IDENTITY (for `triune host --server` etc.) must not
    // carry the /c/<id> path. Guard that createWindow sets `serverUrl: serverUrl`
    // (the clean value), not `serverUrl: destination`/`loadUrl`.
    assert.match(
      liveCode,
      /serverUrl:\s*destination\s*\?\s*serverUrl\s*:\s*null/,
      [
        "createWindow no longer stores the clean serverUrl as the window's server",
        "identity — it must keep the /c/<id> path out of `triune host --server`.",
        "Restore `serverUrl: destination ? serverUrl : null` in the windows.set call.",
      ].join(" "),
    );
  });
});

// Guards for the deep-link INGESTION + ORCHESTRATION wiring. The pure
// decision logic is unit-tested in deepLink.test.js; these guard that main.js
// still wires the OS entry points (open-url / second-instance / argv), the
// serialized queue, the protocol registration, and the orchestrator — the
// half no behavior test can see. Losing any silently reopens the readiness
// race (macOS open-url before whenReady) or the single-instance funnel.
describe("deep-link ingestion wiring (src/main.js)", () => {
  it("registers open-url with preventDefault + enqueueDeepLink as live code", () => {
    assert.match(
      liveCode,
      /app\.on\("open-url"[\s\S]{0,120}event\.preventDefault\(\)[\s\S]{0,80}enqueueDeepLink\(/,
      [
        "main.js no longer handles the macOS `open-url` event. Without preventDefault",
        "the OS also hands the URL to the default browser, and without enqueueDeepLink",
        "the pre-ready race (open-url can fire before whenReady) touches windows that",
        "don't exist yet. Restore app.on('open-url') → preventDefault + enqueueDeepLink.",
      ].join(" "),
    );
  });

  it("scans second-instance argv for triune:// and enqueues as live code", () => {
    assert.match(
      liveCode,
      /app\.on\("second-instance"[\s\S]{0,220}startsWith\("triune:\/\/"\)[\s\S]{0,60}enqueueDeepLink\(/,
      [
        "main.js no longer scans second-instance argv for triune://. Windows/Linux",
        "warm-start deep links (a second launch funneled by the single-instance lock)",
        "would be ignored. Restore the argv scan → enqueueDeepLink inside second-instance.",
      ].join(" "),
    );
  });

  it("registers the triune:// scheme as live code", () => {
    assert.match(
      liveCode,
      /setAsDefaultProtocolClient\("triune"\)/,
      [
        "main.js no longer calls app.setAsDefaultProtocolClient('triune'), so dev",
        "(`electron .`) clicks on a triune:// link won't route to the running dev",
        "instance. The packaged build's manifest registration is separate (package.json",
        "build.protocols). Restore the runtime call.",
      ].join(" "),
    );
  });

  it("gates the launch window on pending deep links as live code", () => {
    assert.match(
      liveCode,
      /pendingDeepLinks\.length > 0[\s\S]{0,80}drainPendingDeepLinks\(\)/,
      [
        "main.js no longer drains pending deep links instead of opening the default",
        "launch window, so a startup deep link would open a redundant default window",
        "next to the deep-link window. Restore the pendingDeepLinks gate in whenReady.",
      ].join(" "),
    );
  });

  it("drains the queue serialized via handleDeepLink as live code", () => {
    assert.match(
      liveCode,
      /void handleDeepLink\(/,
      [
        "main.js no longer calls handleDeepLink from the drain, so queued deep links",
        "would never be opened. Restore `void handleDeepLink(next)` in drainPendingDeepLinks.",
      ].join(" "),
    );
  });

  it("routes in-place navigation through the triune:open-path channel", () => {
    assert.match(
      liveCode,
      /send\("triune:open-path"/,
      [
        "main.js no longer sends triune:open-path to the SPA, so reuse-inplace deep",
        "links would focus a window without navigating it. Restore sendOpenPath's",
        "webContents.send('triune:open-path', path).",
      ].join(" "),
    );
  });

  it("decides via chooseDeepLinkStrategy as live code", () => {
    assert.match(
      liveCode,
      /chooseDeepLinkStrategy\(\{[\s\S]{0,80}targetOrigin[\s\S]{0,260}knownOrigins:/,
      [
        "main.js no longer drives deep-link window selection through the PURE",
        "chooseDeepLinkStrategy (unit-tested in deepLink.test.js). Inlining the",
        "decision would lose the reuse/reload/consent table. Restore the call.",
      ].join(" "),
    );
  });

  it("reloads/repoints via loadServerUrl(..., parsed.path) as live code", () => {
    assert.match(
      liveCode,
      /loadServerUrl\(\w+, \w+, parsed\.path\)/,
      [
        "main.js no longer reloads/repoints through loadServerUrl, so the mount-aware",
        "join and the clean-serverUrl identity (no /c/<id>) could be bypassed by a",
        "raw win.loadURL. Restore a loadServerUrl(<win>, <serverUrl>, parsed.path) call.",
      ].join(" "),
    );
  });

  it("contacts no unknown origin if deep link consent is declined", async (t) => {
    const h = loadNavigationHarness();
    t.after(h.cleanup);
    // A malformed saved URL must not exempt the target from confirmation.
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({ recent_servers: ["https://user@other.example/"] }),
    );
    let prompted = false;
    h.electron.dialog.showMessageBox = async () => {
      prompted = true;
      return { response: 0 };
    };
    await h.api.handleDeepLink("triune://other.example/c/new-chat");
    assert.equal(prompted, true);
    assert.deepEqual(h.calls.manifests, []);
    assert.deepEqual(h.calls.loadURL, []);
  });
});

// HTTP 4xx/5xx commits as a successful Chromium navigation (empty body → black
// window against backgroundColor), so did-fail-load never fires. did-navigate
// carries httpResponseCode for main-frame navigations — fall back to setup
// with ?error=&url= the same way the net-error path does.
describe("HTTP error status fallback (src/main.js)", () => {
  // loadSetupPage defers its navigation to the next tick (see main.js), so the
  // fallback's loadFile lands a macrotask after the event is emitted.
  const flush = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

  it("routes a 404 to the setup error surface with the mounted server URL", async (t) => {
    const harness = loadNavigationHarness();
    t.after(harness.cleanup);

    harness.emit("did-navigate", "https://host.example/ml/triune/health", 404, "Not Found");
    await flush();

    assert.equal(harness.calls.loadFile.length, 1);
    assert.equal(harness.calls.loadFile[0][0], harness.api.SETUP_PAGE);
    const params = new URLSearchParams(harness.calls.loadFile[0][1].search);
    assert.equal(params.get("error"), "404 Not Found");
    assert.equal(params.get("url"), "https://host.example/ml/triune");
  });

  it("routes a 503 to the same setup error surface", async (t) => {
    const harness = loadNavigationHarness();
    t.after(harness.cleanup);

    harness.emit("did-navigate", "https://host.example/ml/triune/", 503, "Service Unavailable");
    await flush();

    assert.equal(harness.calls.loadFile.length, 1);
    const params = new URLSearchParams(harness.calls.loadFile[0][1].search);
    assert.equal(params.get("error"), "503 Service Unavailable");
    assert.equal(params.get("url"), "https://host.example/ml/triune");
  });

  it("does not fall back for successful or redirect navigations", async (t) => {
    const harness = loadNavigationHarness();
    t.after(harness.cleanup);

    harness.emit("did-navigate", "https://host.example/ml/triune/", 200, "OK");
    harness.emit("did-navigate", "https://host.example/ml/triune/login", 302, "Found");
    await flush();

    assert.deepEqual(harness.calls.loadFile, []);
  });

  it("ignores a duplicate failure after the first fallback unpins the window", async (t) => {
    const harness = loadNavigationHarness();
    t.after(harness.cleanup);

    const failedUrl = "https://host.example/ml/triune/health";
    harness.emit("did-navigate", failedUrl, 503, "Service Unavailable");

    assert.equal(harness.api.windows.get(harness.win).origin, null);
    // Unpinning makes the origin guard reject re-entry.
    harness.emit("did-navigate", failedUrl, 503, "Service Unavailable");
    await flush();

    assert.equal(harness.calls.loadFile.length, 1);
  });

  it("keeps the network-error fallback and ignores ERR_ABORTED", async (t) => {
    const harness = loadNavigationHarness();
    t.after(harness.cleanup);

    harness.emit(
      "did-fail-load",
      -105,
      "NAME_NOT_RESOLVED",
      "https://host.example/ml/triune/",
      true,
    );
    await flush();
    assert.equal(harness.calls.loadFile.length, 1);

    const aborted = loadNavigationHarness();
    t.after(aborted.cleanup);
    aborted.emit("did-fail-load", -3, "ABORTED", "https://host.example/ml/triune/", true);
    await flush();
    assert.deepEqual(aborted.calls.loadFile, []);
  });
});

describe("browser-view teardown on server change (src/main.js)", () => {
  it("closes views on a mount switch within the same origin", (t) => {
    const serverUrl = "https://server.example/team/123";
    const h = loadNavigationHarness({ serverUrl });
    t.after(h.cleanup);
    h.api.windows.get(h.win).browserRegistry = h.api.createBrowserRegistryForWindow(h.win);
    h.api.setWindowServerUrl(h.win, serverUrl);
    assert.deepEqual(h.browserRegistryCalls.closeAll, []);
    h.api.setWindowServerUrl(h.win, serverUrl.replace("123", "456"));
    assert.deepEqual(h.browserRegistryCalls.closeAll, ["server-changed"]);
  });

  it("closes the window's browserRegistry when pinWindow changes origin", () => {
    assert.match(
      liveCode,
      /function pinWindow\(win,\s*origin,\s*attemptToKeep\)\s*\{[\s\S]{0,700}browserRegistry\?\.closeAll\(/,
      [
        "pinWindow no longer closes the window's embedded-browser views when the",
        "origin changes. Leaving a server (Connect to new server / Change Server / switch)",
        "navigates the window away and tears down the renderer WITHOUT running",
        "BrowserPane's unmount detach, so the native WebContentsView keeps painting over",
        "the setup/welcome page. Restore the closeAll call in pinWindow.",
      ].join(" "),
    );
  });

  it("guards the teardown so the initial cold-connect pin doesn't fire it", () => {
    assert.match(
      liveCode,
      /function pinWindow\(win,\s*origin,\s*attemptToKeep\)\s*\{[\s\S]{0,700}state\.origin\s*!=\s*null[\s\S]{0,120}browserRegistry\?\.closeAll\(/,
      [
        "The closeAll in pinWindow is no longer guarded on a prior origin. Without the",
        "state.origin != null guard the initial pin (setup→first connect) would try to",
        "close a registry with nothing open. Keep the guard.",
      ].join(" "),
    );
  });
});

describe("onboarding runner IPC", () => {
  const server = "https://host.example/ml/triune";
  const setupFrame = (h) => ({ url: `file://${h.api.SETUP_PAGE}` });
  // main.js runs in its own VM context: compare its values structurally, and
  // match its errors by name (their classes differ from this realm's).
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const typeError = { name: "TypeError" };
  // A setup-page sender that can be closed mid-request.
  function setupSender() {
    let destroyed = false;
    return {
      send() {},
      once() {},
      removeListener() {},
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true;
      },
    };
  }
  function harness(t, options) {
    const h = loadNavigationHarness({ serverUrl: server, ...options });
    t.after(h.cleanup);
    h.api.registerIpc();
    return h;
  }

  it("serves only the setup page, and rejects bad input", async (t) => {
    const h = harness(t);
    const connect = h.ipc.get("triune:connect-runner");
    const sender = setupSender();
    await assert.rejects(
      connect({ sender, senderFrame: { url: server } }, server, "local"),
      /only available to the setup page/,
    );
    await assert.rejects(
      connect({ sender, senderFrame: setupFrame(h) }, server, "sandbox"),
      typeError,
    );
    await assert.rejects(connect({ sender, senderFrame: setupFrame(h) }, 42, "local"), typeError);
  });

  it("names the missing launcher when this laptop has no host CLI", async (t) => {
    const h = harness(t);
    const event = { sender: setupSender(), senderFrame: setupFrame(h) };
    const result = await h.ipc.get("triune:connect-runner")(event, server, "local");
    assert.equal(result.ok, false);
    assert.match(result.error, /triune CLI was not found/);
  });

  it("records a local runner only after its connect succeeds", async (t) => {
    const recorded = (h) => JSON.parse(fs.readFileSync(h.settingsPath, "utf8")).onboarding_runner;
    const options = { cliPath: "/usr/local/bin/triune" };
    const connect = (h) =>
      h.ipc.get("triune:connect-runner")(
        { sender: setupSender(), senderFrame: setupFrame(h) },
        server,
        "local",
      );
    const failed = harness(t, { ...options, hostConnectResult: { ok: false } });
    assert.equal((await connect(failed)).ok, false);
    assert.equal(fs.existsSync(failed.settingsPath) ? recorded(failed) : undefined, undefined);
    const connected = harness(t, { ...options, hostConnectResult: { ok: true } });
    assert.equal((await connect(connected)).ok, true);
    assert.equal(recorded(connected).runner, "local");
    assert.equal(recorded(connected).serverUrl, server);
  });

  it("starts nothing if setup is already closed", async (t) => {
    const h = harness(t);
    const sender = setupSender();
    sender.destroy();
    const pending = h.ipc.get("triune:connect-runner")(
      { sender, senderFrame: setupFrame(h) },
      server,
      "local",
    );
    assert.deepEqual(plain(await pending), { ok: false, canceled: true });
  });

  describe("handing the runner to the server page", () => {
    const pageEvent = (h) => ({ sender: h.webContents, senderFrame: { url: server } });
    const settings = (h) => JSON.parse(fs.readFileSync(h.settingsPath, "utf8"));
    const record = (h, entry) =>
      fs.writeFileSync(h.settingsPath, JSON.stringify({ onboarding_runner: entry }));

    it("hands a fresh choice to its own server once", (t) => {
      const h = harness(t);
      record(h, { serverUrl: server, runner: "local", at: Date.now() });
      const take = h.ipc.get("triune:take-onboarding-runner");
      h.setUrl(server + "-sibling/c/chat");
      assert.equal(take(pageEvent(h)), null);
      h.setUrl(server + "/nested/c/chat");
      assert.equal(take(pageEvent(h)), null);
      h.api.setWindowServerUrl(h.win, server + "/other");
      h.setUrl(server + "/other");
      assert.equal(take(pageEvent(h)), null);
      h.api.setWindowServerUrl(h.win, server);
      h.setUrl(server + "/c/chat");
      assert.equal(take(pageEvent(h)), "local");
      assert.equal(settings(h).onboarding_runner, undefined);
      assert.equal(take(pageEvent(h)), null);
    });

    it("keeps another server's choice, and drops a stale one", (t) => {
      const h = harness(t);
      const take = h.ipc.get("triune:take-onboarding-runner");
      record(h, { origin: "https://other.example", runner: "local", at: Date.now() });
      assert.equal(take(pageEvent(h)), null);
      assert.equal(settings(h).onboarding_runner.origin, "https://other.example");

      record(h, {
        serverUrl: server,
        runner: "local",
        at: Date.now() - 60 * 60 * 1000,
      });
      assert.equal(take(pageEvent(h)), null);
      assert.equal(settings(h).onboarding_runner, undefined);
    });
  });
});

it("keeps native feedback through cold authentication and the server document load", async (t) => {
  const tick = () =>
    new Promise((resolve) => {
      setImmediate(resolve);
    });
  let finishAuth, finishLoad;
  const auth = new Promise((resolve) => {
    finishAuth = resolve;
  });
  const load = new Promise((resolve) => {
    finishLoad = resolve;
  });
  const target = "https://server.example/";
  const h = loadNavigationHarness({
    serverUrl: target,
    manifest: { manifestVersion: 1, auth: { mode: "oidc", sessionCookie: "__Host-ap_session" } },
    oidc: { refresh: () => auth },
    acceptedSessions: new Set(["renewed"]),
    loadServer: () => load,
  });
  t.after(h.cleanup);
  const pending = h.api.loadServerUrl(h.win, target);
  await tick();
  assert.equal(h.calls.loading.at(-1).label, "Signing in…");
  assert.equal(h.calls.loadURL.length, 0);
  finishAuth({ token: "renewed", expiresIn: 3600 });
  await tick();
  assert.equal(h.calls.loading.at(-1).label, "Opening Triune…");
  assert.equal(h.calls.loadURL.length, 1);
  const attempt = h.calls.loading.at(-1).attempt;
  finishLoad();
  await pending;
  assert.deepEqual(h.calls.loading.at(-1), { action: "hide", attempt });
});

it("dismisses native loading feedback when the server document fails", async (t) => {
  const h = loadNavigationHarness({
    loadServer: async () => {
      throw new Error("connection lost");
    },
  });
  t.after(h.cleanup);
  await assert.rejects(h.api.loadServerUrl(h.win, "https://example.com/"), /connection lost/);
  const shown = h.calls.loading.find((call) => call.action === "show");
  assert.equal(shown.label, "Opening Triune…");
  assert.deepEqual(h.calls.loading.at(-1), { action: "hide", attempt: shown.attempt });
});

describe("OIDC system-browser sign-in wiring", () => {
  const server = "https://triune.example";
  const oidcManifest = {
    manifestVersion: 1,
    auth: { mode: "oidc", sessionCookie: "__Host-ap_session" },
  };
  const minted = (token) => async () => ({ token, expiresIn: 3600 });
  const settle = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  const setupQuery = (h) => new URLSearchParams(h.calls.loadFile.at(-1)?.[1]?.search ?? "");

  it("signs in through the system browser on Connect, then loads the app", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { signIn: minted("browser-session") },
      acceptedSessions: new Set(["browser-session"]),
    });
    t.after(h.cleanup);
    await h.api.loadServerUrl(h.win, server, undefined, { interactive: true });
    assert.equal(h.calls.oidc.signIn, 1);
    const [cookie] = h.calls.cookiesSet;
    assert.equal(cookie.name, "__Host-ap_session");
    assert.equal(cookie.value, "browser-session");
    assert.equal(cookie.httpOnly, true);
    assert.deepEqual(h.calls.loadURL.at(-1), [server]);
    assert.equal(h.calls.focused, 1);
    assert.equal(h.api.windows.get(h.win).authKind, "oidc");
  });

  it("restores from the stored grant without opening the browser", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(h.cleanup);
    await h.api.loadServerUrl(h.win, server);
    assert.equal(h.calls.oidc.refresh, 1);
    assert.equal(h.calls.oidc.signIn, 0);
    assert.deepEqual(h.calls.loadURL.at(-1), [server]);
  });

  it("returns a restore it can't renew to the connect screen, explaining why", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server, manifest: oidcManifest });
    t.after(h.cleanup);
    await assert.rejects(h.api.loadServerUrl(h.win, server));
    await settle();
    assert.equal(h.calls.oidc.signIn, 0);
    assert.deepEqual(h.calls.loadURL, []);
    assert.equal(
      setupQuery(h).get("error"),
      "Sign in to triune.example to continue. Select Connect to open your browser.",
    );
    assert.equal(setupQuery(h).get("url"), server);
    assert.equal(h.api.windows.get(h.win).origin, null);
  });

  it("names an expired grant in the message", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: {
        refresh: async () =>
          Promise.reject(Object.assign(new Error("x"), { code: "expired_token" })),
      },
    });
    t.after(h.cleanup);
    await assert.rejects(h.api.loadServerUrl(h.win, server));
    await settle();
    assert.equal(
      setupQuery(h).get("error"),
      "Your sign-in to triune.example has expired. Select Connect to sign in again in your browser.",
    );
  });

  it("renews in place when the app asks to sign in again", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(h.cleanup);
    await h.api.loadServerUrl(h.win, server);
    h.setUrl(`${server}/c/1`);
    h.emit("did-navigate", `${server}/c/1`, 200);
    let prevented = false;
    h.webContents.emitWith(
      "will-navigate",
      { preventDefault: () => (prevented = true) },
      `${server}/auth/login?return_to=/c/1`,
    );
    await settle();
    assert.equal(prevented, true, "the IdP must not load in the window");
    assert.equal(h.calls.oidc.refresh, 2);
    assert.deepEqual(h.calls.loadURL.at(-1), [`${server}/c/1`]);
  });

  it("signs out in place and returns to the connect screen without an error", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(h.cleanup);
    await h.api.loadServerUrl(h.win, server);
    let prevented = false;
    h.webContents.emitWith(
      "will-navigate",
      { preventDefault: () => (prevented = true) },
      `${server}/auth/logout`,
    );
    await settle();
    assert.equal(prevented, true);
    assert.equal(h.calls.oidc.signOut, 1);
    assert.equal(setupQuery(h).get("url"), server);
    assert.equal(setupQuery(h).get("error"), null);
  });

  it("signs out from the server picker, as the app's own sign-out does", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(h.cleanup);
    h.api.registerIpc();
    await h.api.loadServerUrl(h.win, server);
    h.setUrl(server);
    const pageEvent = { sender: h.webContents, senderFrame: { url: server } };
    assert.equal((await h.ipc.get("triune:get-server-picker")(pageEvent)).canSignOut, true);
    assert.equal(await h.ipc.get("triune:sign-out-of-server")(pageEvent), true);
    await settle();
    assert.equal(h.calls.oidc.signOut, 1);
    assert.equal(setupQuery(h).get("url"), server);
    assert.equal(setupQuery(h).get("error"), null);
  });

  it("still reports an incomplete sign-out when clearing the session cookie fails", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(h.cleanup);
    await h.api.loadServerUrl(h.win, server);
    h.electron.session.defaultSession.cookies.remove = async () => {
      throw new Error("cookie store unavailable");
    };
    assert.equal(await h.api.signOutOfServer(h.win), false);
    await settle();
    assert.equal(setupQuery(h).get("url"), server);
    assert.match(setupQuery(h).get("error"), /^Couldn't finish signing out of /);
  });

  it("enables Sign Out only once the browser sign-in finished", async (t) => {
    let finishSignIn;
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: {
        signIn: () =>
          new Promise((resolve) => {
            finishSignIn = () => resolve({ token: "browser-session", expiresIn: 3600 });
          }),
      },
      acceptedSessions: new Set(["browser-session"]),
    });
    t.after(h.cleanup);
    h.electron.BrowserWindow.getFocusedWindow = () => h.win;
    h.api.buildMenu();
    const item = h.calls.appMenu.getMenuItemById("sign_out_server");
    const connecting = h.api.loadServerUrl(h.win, server, undefined, { interactive: true });
    await settle();
    assert.equal(typeof finishSignIn, "function", "browser sign-in never started");
    assert.equal(item.enabled, false, "enabled while the browser sign-in is still pending");
    finishSignIn();
    await connecting;
    assert.equal(item.enabled, true);
    const expiry = h.calls.appMenu.getMenuItemById("simulate_session_expiry");
    assert.equal(expiry.enabled, true);
    expiry.click();
    await until(() => h.calls.cookiesRemoved?.length, "cookie removal");
    assert.deepEqual(h.calls.cookiesRemoved, [[server + "/", "__Host-ap_session"]]);
  });

  it("offers no Sign out for a server whose sign-in isn't the shell's", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server, manifest: { manifestVersion: 1 } });
    t.after(h.cleanup);
    h.api.registerIpc();
    await h.api.loadServerUrl(h.win, server);
    h.setUrl(server);
    const pageEvent = { sender: h.webContents, senderFrame: { url: server } };
    assert.equal((await h.ipc.get("triune:get-server-picker")(pageEvent)).canSignOut, false);
    assert.equal(await h.ipc.get("triune:sign-out-of-server")(pageEvent), false);
    assert.equal(h.api.windows.get(h.win).origin, server);
  });

  it("leaves accounts mode and servers without an auth block signing in in the window", async (t) => {
    // Each case builds its own harness; they run serially to keep stubs apart.
    /* oxlint-disable no-await-in-loop */
    for (const manifest of [
      { manifestVersion: 1, auth: { mode: "accounts", sessionCookie: "ap_session" } },
      { manifestVersion: 1 },
      {},
    ]) {
      const h = loadNavigationHarness({ serverUrl: server, manifest });
      t.after(h.cleanup);
      await h.api.loadServerUrl(h.win, server, undefined, { interactive: true });
      assert.equal(h.calls.oidc.refresh + h.calls.oidc.signIn, 0);
      assert.deepEqual(h.calls.loadURL.at(-1), [server]);
      assert.equal(h.api.windows.get(h.win).authKind, null);
    }
    /* oxlint-enable no-await-in-loop */
  });

  it("remembers the server's OIDC setup and uses it when the manifest can't be read", async (t) => {
    const first = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(first.cleanup);
    await first.api.loadServerUrl(first.win, server);
    const saved = JSON.parse(fs.readFileSync(first.settingsPath, "utf8"));
    assert.deepEqual(saved.oidc_servers, { [server]: "__Host-ap_session" });

    // A manifest fetch that failed (the pre-manifest baseline) must not fall
    // back to loading the IdP in the window.
    const later = loadNavigationHarness({
      serverUrl: server,
      manifest: {},
      oidc: { refresh: minted("renewed") },
      acceptedSessions: new Set(["renewed"]),
    });
    t.after(later.cleanup);
    fs.writeFileSync(later.settingsPath, JSON.stringify(saved));
    await later.api.loadServerUrl(later.win, server);
    assert.equal(later.calls.oidc.refresh, 1);
    assert.equal(later.api.windows.get(later.win).authKind, "oidc");
  });

  it("forgets the OIDC setup when the server's manifest says it signs in another way", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: { manifestVersion: 1, auth: { mode: "accounts", sessionCookie: "ap_session" } },
    });
    t.after(h.cleanup);
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({ oidc_servers: { [server]: "__Host-ap_session" } }),
    );
    await h.api.loadServerUrl(h.win, server);
    assert.equal(h.calls.oidc.refresh, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")).oidc_servers, {});
  });

  it("does not restore another port's saved sign-in after a manifest failure", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server });
    t.after(h.cleanup);
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({ oidc_servers: { [server]: "__Host-ap_session" } }),
    );
    await h.api.loadServerUrl(h.win, server + ":8443/");
    assert.equal(h.calls.oidc.refresh, 0);
    assert.equal(h.calls.oidc.signIn, 0);
    assert.equal(h.api.windows.get(h.win).authKind, null);
  });
});

describe("find bar teardown (src/main.js)", () => {
  function openBar() {
    const h = loadNavigationHarness();
    const stops = [];
    h.webContents.isDestroyed = () => false;
    h.webContents.stopFindInPage = (action) => stops.push(action);
    h.win.removeListener = () => {};
    h.api.openFindBar(h.win);
    return { h, stops, bar: h.findBars[0] };
  }

  it("clears the search and refocuses the parent when the bar closes", (t) => {
    const { h, stops, bar } = openBar();
    t.after(h.cleanup);
    bar.close();
    assert.deepEqual(stops, ["clearSelection"]);
    assert.equal(h.calls.focused, 1);
  });

  it("skips the parent's webContents once Cmd+W has destroyed them", (t) => {
    const { h, bar } = openBar();
    t.after(h.cleanup);
    h.webContents.isDestroyed = () => true;
    h.webContents.stopFindInPage = () => {
      throw new TypeError("Object has been destroyed");
    };
    assert.doesNotThrow(() => bar.close());
    assert.equal(h.calls.focused, undefined);
  });
});

it("remembers native hosting consent only for the confirmed deployment", async (t) => {
  const server = "https://team.example/apps/one";
  const cliPath = "/test/triune";
  const h = loadNavigationHarness({ serverUrl: server, cliPath });
  t.after(h.cleanup);
  h.api.registerIpc();
  fs.writeFileSync(
    h.settingsPath,
    JSON.stringify({ allowed_hosting_origins: [new URL(server).origin] }),
  );
  const prompts = [];
  h.electron.dialog.showMessageBox = async (_win, options) => {
    prompts.push(options.detail);
    return { response: prompts.length === 1 ? 2 : 0 };
  };
  const start = () =>
    h.ipc.get("triune:host-control")(
      { sender: h.webContents, senderFrame: { url: h.webContents.getURL() } },
      "start",
    );
  assert.equal((await start()).ok, true);
  assert.equal((await start()).ok, true);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(server));
  const sibling = "https://team.example/apps/two";
  await h.api.loadServerUrl(h.win, sibling);
  assert.equal((await start()).ok, false);
  assert.ok(prompts[1].includes(sibling));
  assert.deepEqual(
    h.calls.hostActions.map(([, , target]) => target),
    [server, server, server, server],
  );
});

describe("completion notification lock state", () => {
  it("routes clicks only while the original server stays selected", async (t) => {
    const server = "https://team.example/app";
    const h = loadNavigationHarness({ serverUrl: server, notificationsSupported: true });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { sender: h.webContents, senderFrame: { url: server } };
    const notify = h.ipc.get("triune:notify");
    const clicks = () =>
      h.calls.progress.filter(({ channel }) => channel === "triune:notification-activated");
    notify(event, { navigatePath: "/c/first" });
    h.calls.lastNotification.emit("click");
    assert.equal(clicks()[0].data, "/c/first");
    notify(event, { navigatePath: "/c/stale" });
    await h.api.loadServerUrl(h.win, server + "/other");
    h.calls.lastNotification.emit("click");
    await h.api.loadServerUrl(h.win, server);
    h.calls.lastNotification.emit("click");
    assert.equal(clicks().length, 1);
  });

  it("checks lock state on each request from the pinned server", (t) => {
    const server = "https://triune.example";
    const h = loadNavigationHarness({ serverUrl: server, notificationsSupported: true });
    t.after(h.cleanup);
    h.api.registerIpc();
    const event = { sender: h.webContents, senderFrame: { url: server } };
    const readLock = h.ipc.get("triune:is-desktop-unlocked");

    for (const state of ["active", "idle", "locked", "unknown"]) {
      h.powerMonitor.getSystemIdleState = () => state;
      assert.equal(readLock(event), state === "active" || state === "idle");
    }

    // An active OS would yield true if the sender were accepted.
    h.powerMonitor.getSystemIdleState = () => "active";
    assert.equal(readLock({ ...event, senderFrame: { url: "https://foreign.example" } }), false);

    const notify = h.ipc.get("triune:notify");
    h.powerMonitor.getSystemIdleState = () => "locked";
    assert.equal(notify(event, { title: "Done", completion: true }), false);
    assert.equal(notify(event, { title: "Input requested" }), true);
    h.powerMonitor.getSystemIdleState = () => "idle";
    assert.equal(notify(event, { title: "Done", completion: true }), true);
  });
});

describe("server names from the manifest", () => {
  const server = "https://triune.example";
  const setupEvent = (h) => ({
    sender: h.webContents,
    senderFrame: { url: `file://${h.api.SETUP_PAGE}` },
  });
  const pageEvent = (h) => ({ sender: h.webContents, senderFrame: { url: server } });
  const saved = (h) => JSON.parse(fs.readFileSync(h.settingsPath, "utf8"));
  const plain = (value) => JSON.parse(JSON.stringify(value));

  it("remembers the name after connecting and shares it with the setup page and picker", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: { manifestVersion: 1, serverName: "Acme Eng" },
    });
    t.after(h.cleanup);
    h.api.registerIpc();
    await h.ipc.get("triune:set-server-url")(setupEvent(h), server);
    assert.deepEqual(saved(h).server_names, { [server]: "Acme Eng" });
    assert.deepEqual(plain(await h.ipc.get("triune:get-server-names")(setupEvent(h))), {
      [server]: "Acme Eng",
    });
    h.setUrl(server);
    const picker = plain(await h.ipc.get("triune:get-server-picker")(pageEvent(h)));
    assert.deepEqual(picker.serverNames, { [server]: "Acme Eng" });
  });

  it("clears a name the server no longer gives", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: { manifestVersion: 1, serverName: null },
    });
    t.after(h.cleanup);
    fs.writeFileSync(h.settingsPath, JSON.stringify({ server_names: { [server]: "Old" } }));
    await h.api.loadServerUrl(h.win, server);
    assert.deepEqual(saved(h).server_names, {});
  });

  it("drops the name with its recent", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server });
    t.after(h.cleanup);
    h.api.registerIpc();
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({
        recent_servers: [`${server}/`, "https://b.example/"],
        server_names: { [server]: "Acme Eng", "https://b.example": "B" },
      }),
    );
    await h.ipc.get("triune:forget-recent-server")(setupEvent(h), `${server}/`);
    assert.deepEqual(saved(h).server_names, { "https://b.example": "B" });
  });

  it("names the server in the connect-screen message, the organization's name first", async (t) => {
    const oidcManifest = {
      manifestVersion: 1,
      auth: { mode: "oidc", sessionCookie: "__Host-ap_session" },
      serverName: "Acme Eng",
    };
    // A first connect that fails: the name comes from the manifest just read,
    // and nothing is saved for a server that never loaded.
    const h = loadNavigationHarness({ serverUrl: server, manifest: oidcManifest });
    t.after(h.cleanup);
    await assert.rejects(h.api.loadServerUrl(h.win, server));
    assert.equal(fs.existsSync(h.settingsPath) ? saved(h).server_names : undefined, undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    const query = new URLSearchParams(h.calls.loadFile.at(-1)[1].search);
    assert.equal(
      query.get("error"),
      "Sign in to Acme Eng (triune.example) to continue. Select Connect to open your browser.",
    );

    const managed = loadNavigationHarness({
      serverUrl: server,
      manifest: oidcManifest,
      managedServers: [`${server}/`],
      managedServerNames: { [`${server}/`]: "Engineering" },
    });
    t.after(managed.cleanup);
    fs.writeFileSync(
      managed.settingsPath,
      JSON.stringify({ server_names: { [server]: "Acme Eng" } }),
    );
    await assert.rejects(managed.api.loadServerUrl(managed.win, server));
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    assert.match(
      new URLSearchParams(managed.calls.loadFile.at(-1)[1].search).get("error"),
      /^Sign in to Engineering to continue/,
    );
  });

  it("keeps a saved name when the manifest couldn't be read", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server, manifest: {} });
    t.after(h.cleanup);
    fs.writeFileSync(h.settingsPath, JSON.stringify({ server_names: { [server]: "Acme Eng" } }));
    await h.api.loadServerUrl(h.win, server);
    assert.deepEqual(saved(h).server_names, { [server]: "Acme Eng" });
  });

  it("prefixes multi-server notifications with the name and the host", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server, notificationsSupported: true });
    t.after(h.cleanup);
    h.api.registerIpc();
    fs.writeFileSync(h.settingsPath, JSON.stringify({ server_names: { [server]: "Production" } }));
    h.api.windows.set({ isDestroyed: () => false }, { origin: "https://other.example" });
    h.setUrl(server);
    await h.ipc.get("triune:notify")(pageEvent(h), { title: "Done" });
    assert.equal(h.calls.notifications.at(-1).title, "[Production (triune.example)] Done");
  });

  it("drops the name of a server that falls off the recents", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server });
    t.after(h.cleanup);
    h.api.registerIpc();
    const recents = [1, 2, 3, 4, 5].map((i) => `https://s${i}.example/`);
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({
        recent_servers: recents,
        server_names: { "https://s1.example": "One", "https://s5.example": "Five" },
      }),
    );
    await h.ipc.get("triune:set-server-url")(setupEvent(h), server);
    assert.deepEqual(saved(h).server_names, { "https://s1.example": "One" });
  });

  it("only gives names to the setup page", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server });
    t.after(h.cleanup);
    h.api.registerIpc();
    assert.throws(() => h.ipc.get("triune:get-server-names")(pageEvent(h)), /setup page/);
  });

  it("ignores malformed saved names", async (t) => {
    const h = loadNavigationHarness({ serverUrl: server });
    t.after(h.cleanup);
    h.api.registerIpc();
    fs.writeFileSync(
      h.settingsPath,
      JSON.stringify({
        server_names: { [server]: "Acme\u202e", "not an origin": "X", "https://b.example": 7 },
      }),
    );
    assert.deepEqual(plain(await h.ipc.get("triune:get-server-names")(setupEvent(h))), {
      [server]: "Acme",
    });
  });

  it("never persists names for a window that must not touch settings", async (t) => {
    const h = loadNavigationHarness({
      serverUrl: server,
      manifest: { manifestVersion: 1, serverName: "Acme Eng" },
    });
    t.after(h.cleanup);
    h.api.windows.get(h.win).ephemeral = true;
    await h.api.loadServerUrl(h.win, server);
    assert.equal(fs.existsSync(h.settingsPath) ? saved(h).server_names : undefined, undefined);
  });
});
