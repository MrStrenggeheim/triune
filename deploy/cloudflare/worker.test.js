import assert from "node:assert/strict";
import { mock, test } from "node:test";

mock.module("@cloudflare/containers", {
  namedExports: {
    Container: class {},
    getContainer(binding, name) {
      assert.equal(name, "singleton");
      return binding;
    },
  },
});
const { default: worker, TriuneServer } = await import("./src/index.js");

const bindings = {
  TRIUNE_ACCOUNTS_BASE_URL: "https://triune.example.test",
  TRIUNE_ACCOUNTS_COOKIE_SECRET: "ab".repeat(32),
  DATABASE_URL: "cloudflare_d1://account:token@database",
  TRIUNE_ARTIFACT_URI: "s3://example",
  AWS_ENDPOINT_URL_S3: "https://r2.example.test",
  AWS_ACCESS_KEY_ID: "example",
  AWS_SECRET_ACCESS_KEY: "synthetic",
};

test("first boot pins admin and subsequent starts omit both bootstrap fields", () => {
  const first = new TriuneServer({}, {
    ...bindings,
    TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME: "ignored",
    TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD: "synthetic password",
  });
  const next = new TriuneServer({}, bindings);
  assert.deepEqual(next.envVars, {
    ...bindings,
    AWS_DEFAULT_REGION: "auto",
    TRIUNE_AUTH_ENABLED: "1",
    TRIUNE_AUTH_PROVIDER: "accounts",
    TRIUNE_ACCOUNTS_AUTO_OPEN: "0",
    HOST: "0.0.0.0",
    PORT: "8000",
  });
  assert.deepEqual(first.envVars, {
    ...next.envVars,
    TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME: "admin",
    TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD: "synthetic password",
  });
});

test("rejects a blank secret and missing or insecure account URLs", () => {
  assert.throws(() => new TriuneServer({}, {
    ...bindings, TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD: " ",
  }), /INIT_ADMIN_PASSWORD/);
  for (const url of [undefined, "http://example.test"]) {
    assert.throws(() => new TriuneServer({}, {
      ...bindings, TRIUNE_ACCOUNTS_BASE_URL: url,
    }), /BASE_URL/);
  }
});

test("HTTP and WebSocket requests reach the singleton unchanged", async () => {
  const TRIUNE = { fetch: (request) => request };
  for (const headers of [{}, { Upgrade: "websocket" }]) {
    const request = new Request(bindings.TRIUNE_ACCOUNTS_BASE_URL, { headers });
    assert.equal(await worker.fetch(request, { TRIUNE }), request);
  }
});
