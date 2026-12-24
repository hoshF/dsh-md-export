/** Host composition without a DSH installation; real Cordis has a separate smoke. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from '../src/index.js';

test('the host loads with current services and releases its route on unload', async () => {
  const routes = new Map();
  const disposers = [];
  let admissionRequest;
  const services = {
    webServer: { register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } },
    connection: { requestRejection(request) {
      admissionRequest = request;
      return 401;
    } },
  };
  for (const dependency of plugin.inject) {
    assert.ok(dependency in services, `unsupported required service: ${dependency}`);
  }
  const ctx = {
    ...services,
    effect(register) { disposers.push(register()); },
  };
  plugin.apply(ctx);
  assert.equal(routes.size, 1);
  const request = { method: 'GET', headers: {}, url: plugin.MD_EXPORT_PATH };
  const response = {
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await routes.get(plugin.MD_EXPORT_PATH).handler(request, response);
  assert.equal(admissionRequest, request);
  assert.equal(response.status, 401);
  assert.equal(response.body, 'unauthorized');
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(routes.size, 0);
});

test('the host supports DSH 0.3 connection.admit() admission results', async () => {
  const routes = new Map();
  const disposers = [];
  let admitted;
  let decision = { rejection: 403 };
  const ctx = {
    webServer: { register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } },
    connection: { admit(request) {
      admitted = request;
      return decision;
    } },
    effect(register) { disposers.push(register()); },
  };
  plugin.apply(ctx);
  const request = { method: 'GET', headers: {}, url: plugin.MD_EXPORT_PATH };
  const response = {
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await routes.get(plugin.MD_EXPORT_PATH).handler(request, response);
  assert.equal(admitted, request);
  assert.equal(response.status, 403);
  assert.equal(response.body, 'forbidden');

  decision = { peer: { principal: { kind: 'owner' } } };
  const missingSession = {
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await routes.get(plugin.MD_EXPORT_PATH).handler(request, missingSession);
  assert.equal(missingSession.status, 400);
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(routes.size, 0);
});
