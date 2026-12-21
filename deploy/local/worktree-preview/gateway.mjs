// Private ingress for the preview. Tailscale Serve supplies the login header.
import http from "node:http";
import { readFileSync } from "node:fs";

const proofFile = process.env.TRIUNE_VAULT_OWNER_FILE;
const ownerProof = proofFile && readFileSync(proofFile, "ascii").trim();
if (proofFile && !/^[a-f0-9]{64}$/.test(ownerProof)) throw new Error("Invalid Vault gateway key");
const vaultPath = /^\/v1\/(?:vault|sessions\/[a-zA-Z0-9_-]+\/vault-requests)(?:\/[a-zA-Z0-9_-]+)*$/;
const origin = process.env.PREVIEW_ORIGIN;
const login = process.env.PREVIEW_LOGIN;
if (!origin || !login) throw new Error("Missing preview origin or tailnet owner");
function authorized(req) {
  return req.headers["tailscale-user-login"] === login &&
    (!req.headers.origin || req.headers.origin === origin);
}
function options(req) {
  const headers = { ...req.headers, host: new URL(origin).host };
  for (const key of Object.keys(headers)) {
    if (/^(cookie$|authorization$|tailscale-|x-forwarded-|x-user-|forwarded$)/i.test(key))
      delete headers[key];
  }
  delete headers["x-triune-vault-owner"];
  if (ownerProof && headers["sec-fetch-site"] === "same-origin" &&
      vaultPath.test(req.url.split("?")[0]) && !headers.upgrade) {
    headers["x-triune-vault-owner"] = ownerProof;
  }
  return { hostname: "127.0.0.1", port: 18517, method: req.method, path: req.url, headers };
}
const server = http.createServer((req, res) => {
  if (!authorized(req)) { res.writeHead(403).end(); return; }
  const proxy = http.request(options(req), upstream => {
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.pipe(res);
    res.on("close", () => upstream.destroy());
  });
  proxy.on("error", () => { if (!res.headersSent) res.writeHead(503); res.end(); });
  res.on("close", () => proxy.destroy());
  req.pipe(proxy);
});
server.on("upgrade", (req, downstream, initial) => {
  if (!authorized(req)) { downstream.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
  const proxy = http.request(options(req));
  proxy.on("upgrade", (res, upstream, head) => {
    downstream.write("HTTP/1.1 101 Switching Protocols\r\n");
    for (let i=0; i<res.rawHeaders.length; i+=2)
      downstream.write(res.rawHeaders[i]+": "+res.rawHeaders[i+1]+"\r\n");
    downstream.write("\r\n");
    if (head.length) downstream.write(head);
    if (initial.length) upstream.write(initial);
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
    downstream.on("close", () => upstream.destroy());
    upstream.on("close", () => downstream.destroy());
    upstream.pipe(downstream).pipe(upstream);
  });
  proxy.on("error", () => downstream.destroy());
  proxy.on("response", res => { res.resume(); downstream.destroy(); });
  proxy.end();
});
server.listen(18516, "127.0.0.1");
