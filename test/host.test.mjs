/**
 * Route tests for the host half.
 *
 * Everything runs against a synthetic DSH home, so the suite is hermetic: no DSH
 * installation, no personal session data. `DSH_HOME` is pointed at a temp
 * directory *before* `src/session.js` is imported, because that module resolves
 * the sessions root once at load time.
 *
 * To check against a real session instead, run `test/smoke-real-session.mjs`.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { writeSession, SESSION_ID, TITLE } from './fixtures.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'dsh-md-export-host-'));

writeSession(home);

// A directory holding two generations: the reader must pick the highest one.
const GENERATION_ID = 'session-fixture-gen-0001';
writeSession(home, { sessionId: GENERATION_ID, generation: 'session.v4.jsonl.zstd' });
writeSession(home, {
  sessionId: GENERATION_ID,
  generation: 'session.jsonl.zstd',
  version: 0,
  events: [{ type: 'session/title', seq: 1, time: 1790000000000, data: { title: 'STALE-GENERATION' } }],
});

// A non-ASCII title, to exercise the ASCII fallback in Content-Disposition.
const CJK_ID = 'session-fixture-cjk-0001';
const CJK_TITLE = '中文标题示例';
writeSession(home, {
  sessionId: CJK_ID,
  events: [{ type: 'session/title', seq: 1, time: 1790000000000, data: { title: CJK_TITLE } }],
});

// A session that has no title yet — the state of a brand-new conversation. The
// client must not treat this as final: the title arrives after the first prompt.
const UNTITLED_ID = 'session-unttl0001-0000-4000-8000-000000000001';
writeSession(home, {
  sessionId: UNTITLED_ID,
  events: [{
    type: 'user/message',
    seq: 1,
    time: 1790000000000,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'untitled' }] },
  }],
});

const EMOJI_ID = 'session-fixture-emoji-limit';
writeSession(home, {
  sessionId: EMOJI_ID,
  events: [{ type: 'session/title', data: { title: `${'a'.repeat(79)}😀` } }],
});

const CORRUPT_ID = 'session-fixture-corrupt-frame';
const { file: corruptFile } = writeSession(home, { sessionId: CORRUPT_ID });
const corruptBytes = readFileSync(corruptFile);
const secondFrame = corruptBytes.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 4);
assert.ok(secondFrame > 0);
corruptBytes[secondFrame] ^= 1;
writeFileSync(corruptFile, corruptBytes);

process.env.DSH_HOME = home;
const { createMdExportHandler, MD_EXPORT_PATH } = await import('../src/index.js');

// The fixture supplies host admission decisions; real Cordis integration is
// exercised by test/compat-runtime.mjs. No real browser credentials are used.
const handler = createMdExportHandler({
  requestRejection: (request) => {
    const status = Number(request.headers['x-test-rejection']);
    return status === 401 || status === 403 ? status : undefined;
  },
});
const server = http.createServer((request, response) => {
  handler(request, response).catch((error) => {
    response.writeHead(500);
    response.end(String(error));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

// Close the listener explicitly: an open handle would keep the test runner
// alive forever, and `process.on('exit')` cannot fire until the loop drains.
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

/** Raw request, so tests can forge the Host header that fetch() refuses to set. */
function raw(pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('exports the conversation as Markdown', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=${SESSION_ID}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const markdown = await response.text();
  assert.match(markdown, /^## Metadata$/m);
  assert.match(markdown, /LAST-FRAME-MARKER/, 'content from the final zstd frame is missing');

  assert.match(response.headers.get('content-disposition'), /^attachment; filename="[^"]+\.md"; filename\*=UTF-8''/);
  assert.equal(decodeURIComponent(response.headers.get('x-dsh-filename')), `${TITLE}.md`);
});

test('a non-ASCII title keeps a usable ASCII fallback filename', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=${CJK_ID}`);
  const disposition = response.headers.get('content-disposition');

  assert.equal(decodeURIComponent(response.headers.get('x-dsh-filename')), `${CJK_TITLE}.md`);
  assert.match(disposition, /filename="[a-z0-9-]+\.md"/, `no ASCII fallback in: ${disposition}`);
  assert.ok(
    disposition.includes(`filename*=UTF-8''${encodeURIComponent(`${CJK_TITLE}.md`)}`),
    `missing RFC 5987 filename*: ${disposition}`,
  );
});

test('a title crossing the filename limit with an emoji still exports successfully', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=${EMOJI_ID}`);
  assert.equal(response.status, 200);
  assert.equal(decodeURIComponent(response.headers.get('x-dsh-filename')), `${'a'.repeat(79)}.md`);
  assert.match(await response.text(), /^## Metadata/m);
});

test('meta=1 returns a lightweight JSON payload carrying the filename', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?meta=1&sessionId=${SESSION_ID}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');

  const meta = await response.json();
  assert.equal(meta.sessionId, SESSION_ID);
  assert.equal(meta.title, TITLE);
  assert.equal(meta.filename, `${TITLE}.md`);
  assert.equal(meta.model, 'fixture-model');
  assert.equal(meta.version, 4);
});

test('a session with no title yet falls back to a short-id filename', async () => {
  const meta = await (await fetch(`${base}${MD_EXPORT_PATH}?meta=1&sessionId=${UNTITLED_ID}`)).json();
  assert.equal(meta.title, null);
  assert.equal(meta.filename, 'dsh-unttl000.md');
});

test('POST accepts the same options as JSON', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SESSION_ID, reasoning: true }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /REASONING-MARKER/);
});

test('picks the highest session-log generation', async () => {
  const meta = await (await fetch(`${base}${MD_EXPORT_PATH}?meta=1&sessionId=${GENERATION_ID}`)).json();
  assert.equal(meta.version, 4, 'the v0 generation was selected instead of the v4 one');
  assert.notEqual(meta.title, 'STALE-GENERATION');
});

test('an unknown session yields 404', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=session-nope`);
  assert.equal(response.status, 404);
  assert.match(await response.text(), /session log not found/);
});

test('a corrupted later frame fails instead of returning a successful partial export', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=${CORRUPT_ID}`);
  assert.equal(response.status, 500);
  assert.match(await response.text(), /markdown export failed/);
});

test('a missing sessionId yields 400', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}`);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /sessionId is required/);
});

test('a malformed JSON body yields 400', async () => {
  const response = await fetch(`${base}${MD_EXPORT_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(response.status, 400);
});

for (const status of [401, 403]) {
  test(`host admission rejection ${status} precedes export validation`, async () => {
    const response = await raw(MD_EXPORT_PATH, {
      headers: { 'x-test-rejection': String(status) },
    });
    assert.equal(response.status, status);
    assert.equal(response.body, status === 401 ? 'unauthorized' : 'forbidden');
  });
}

test('an unsupported method yields 405', async () => {
  const response = await raw(`${MD_EXPORT_PATH}?sessionId=${SESSION_ID}`, { method: 'PUT' });
  assert.equal(response.status, 405);
});

for (const [forwarded, protocol] of [
  ['HTTPS', 'https'],
  ['https,http', 'https'],
  [' HTTP , HTTPS ', 'http'],
  ['ftp,https', 'http'],
]) {
  test(`source URL handles X-Forwarded-Proto ${JSON.stringify(forwarded)}`, async () => {
    const response = await fetch(`${base}${MD_EXPORT_PATH}?sessionId=${SESSION_ID}`, {
      headers: { 'x-forwarded-proto': forwarded },
    });
    assert.equal(response.status, 200);
    const markdown = await response.text();
    assert.ok(markdown.includes(`- **URL:** ${protocol}://127.0.0.1:${port}\n`));
  });
}
