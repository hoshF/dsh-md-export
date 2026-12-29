/**
 * Exercise real Cordis and Connection from a built DSH runtime with synthetic data.
 * DSH_RUNTIME_ROOT must contain node_modules/@deepseek-ai (outside app.asar).
 * No running App, personal credentials, network, or personal sessions are used.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeSession, SESSION_ID, TITLE } from './fixtures.mjs';

const root = process.env.DSH_RUNTIME_ROOT;
assert.ok(root, 'Set DSH_RUNTIME_ROOT to a built DSH runtime containing node_modules');
const modulePath = (name) => path.join(root, 'node_modules/@deepseek-ai', name, 'lib/index.js');
const load = (name) => import(pathToFileURL(modulePath(name)));
const { Context } = await load('cordis');
const Connection = await load('dsh-client-connection');
const hasTokenAuth = existsSync(modulePath('dsh-host-authentication-token'));
const TokenAuth = hasTokenAuth ? await load('dsh-host-authentication-token') : null;
const { evaluatePluginCompatibility } = await load('dsh-app-boot');
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const version of [
  '0.2.0-rc.2', '0.2.1-rc.2', '0.2.2-rc.1', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-rc.2',
]) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined);
}
for (const version of ['0.1.7', '0.2.0-rc.1', '0.4.0-rc.3', '0.4.0']) {
  assert.ok(evaluatePluginCompatibility(manifest, {}, version));
}
const home = mkdtempSync(path.join(tmpdir(), 'dsh-md-export-compat-'));
process.env.DSH_HOME = home;
writeSession(home);
const plugin = await import('../src/index.js');
const ctx = new Context();
const routes = new Map();
const webServer = {
  host: '10.0.0.5', protocol: 'http:',
  register(route) {
    routes.set(`${route.kind}:${route.path}`, route);
    return () => routes.delete(`${route.kind}:${route.path}`);
  },
};
ctx.provide('webServer', webServer);
const records = new Map();
ctx.provide('credentials', {
  async modifyRecord(key, update) {
    const next = await update(records.get(key));
    if (next !== undefined) records.set(key, next);
    return records.get(key);
  },
});
let connectionFiber;
let authFiber;
const fiber = ctx.plugin(plugin);
const routeKey = `exact:${plugin.MD_EXPORT_PATH}`;
function response() {
  return {
    destroyed: false,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; },
  };
}
const request = (host, extra = {}) => ({
  method: 'GET', url: `${plugin.MD_EXPORT_PATH}?sessionId=${SESSION_ID}`,
  headers: { host, ...extra },
  socket: { encrypted: webServer.protocol === 'https:', destroyed: false },
});
async function call(req) {
  const res = response();
  await routes.get(routeKey).handler(req, res);
  return res;
}
async function login(host) {
  const scheme = webServer.protocol === 'https:' ? 'https' : 'http';
  if (TokenAuth) {
    const entries = [];
    ctx.emit('webserver/entry-url', `${scheme}://${host}/`, entries);
    assert.ok(entries.length > 0, 'token auth must contribute an entry URL');
    const parsed = new URL(entries[0].url);
    const res = response();
    await ctx.waterfall(
      'webserver/request',
      { method: 'GET', url: `${parsed.pathname}${parsed.search}`, headers: { host }, socket: { destroyed: false } },
      res,
      async () => {},
    );
    assert.equal(res.status, 303);
    const setCookie = Array.isArray(res.headers['Set-Cookie'] ?? res.headers['set-cookie'])
      ? (res.headers['Set-Cookie'] ?? res.headers['set-cookie'])[0]
      : (res.headers['Set-Cookie'] ?? res.headers['set-cookie']);
    return setCookie.split(';')[0];
  }
  const connection = ctx.get('connection');
  const url = connection.authenticatedUrl(`${scheme}://${host}/`);
  const res = response();
  connection.authorizeIndex({ method: 'GET', url, headers: { host } }, res);
  assert.equal(res.status, 303);
  return res.headers['set-cookie'].split(';')[0];
}
async function startConnection(trustedHosts) {
  connectionFiber = ctx.plugin(Connection, { trustedHosts });
  await connectionFiber.await();
  if (TokenAuth) {
    authFiber = ctx.plugin(TokenAuth, { logoutRealm: 'compat-test' });
    await authFiber.await();
  }
  await new Promise(setImmediate);
  await fiber.await();
}
async function stopConnection() {
  if (authFiber) {
    await authFiber.dispose();
    authFiber = undefined;
  }
  if (connectionFiber) {
    await connectionFiber.dispose();
    connectionFiber = undefined;
  }
  await new Promise(setImmediate);
  await fiber.await();
}
try {
  await fiber.await();
  assert.equal(routes.has(routeKey), false, 'wait for Connection before mounting the export route');
  await startConnection(['harness.internal', 'proxy.example:8443']);
  assert.ok(routes.has(routeKey), 'route must activate without webRuntime or webStartup');
  assert.equal((await call(request('127.0.0.1'))).status, 401);
  assert.equal((await call(request('evil.example'))).status, 403);
  for (const host of ['127.0.0.1', 'harness.internal:3080', 'proxy.example:8443', '10.0.0.5:3080']) {
    const cookie = await login(host);
    const req = request(host, { cookie });
    const res = await call(req);
    assert.equal(res.status, 200, host);
    assert.match(res.body, /LAST-FRAME-MARKER/);
    assert.equal(decodeURIComponent(res.headers['X-Dsh-Filename']), `${TITLE}.md`);
    const meta = await call({ ...req, url: `${req.url}&meta=1` });
    assert.equal(JSON.parse(meta.body).title, TITLE);
    assert.equal((await call(request(host, { cookie, 'sec-fetch-site': 'cross-site' }))).status, 403);
    assert.equal((await call(request(host, { cookie, origin: 'https://evil.example' }))).status, 403);
  }
  assert.equal((await call(request('proxy.example:9443'))).status, 403);
  webServer.protocol = 'https:';
  const cookie = await login('harness.internal:443');
  const secure = await call(request('harness.internal:443', { cookie, origin: 'https://harness.internal' }));
  assert.equal(secure.status, 200);
  assert.match(secure.body, /https:\/\/harness\.internal:443/);
  await stopConnection();
  assert.equal(routes.has(routeKey), false, 'withdrawing Connection must remove the route');
  await startConnection(['harness.internal']);
  assert.ok(routes.has(routeKey), 'restoring Connection must remount the route');
  assert.equal((await call(request('127.0.0.1'))).status, 401);
  await fiber.dispose();
  assert.equal(routes.has(routeKey), false);
  console.log('PASS: real Cordis activation, Connection login and 401/403, trusted host ports, bind address, HTTPS, Markdown/metadata, dependency reload, unload, and engines.dsh');
} finally {
  await fiber.dispose();
  await stopConnection();
  rmSync(home, { recursive: true, force: true });
}
