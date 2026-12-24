/**
 * Host HTTP route for reading session logs and exporting Markdown.
 */

import { findSessionFile, readSessionLog, hasZstdSupport } from './session.js';
import {
  renderMarkdown, markdownFilename, extractTitle, extractModel, fallbackMarkdownFilename,
} from './render.js';

export const name = 'md-export';
export const inject = ['webServer', 'connection'];

/**
 * Keep in sync with ENDPOINT in lib/client.js, which cannot import host ESM.
 */
export const MD_EXPORT_PATH = '/api/md-export';
/** Body cap: only a session id and boolean export flags are accepted. */
const MAX_BODY_BYTES = 4096;
/** Content-Disposition filename= accepts printable ASCII only. */
const ASCII_ONLY = /^[\x20-\x7e]+$/;

// ------------------------------------------------------------------ request helpers

function headerValue(headers, key) {
  const value = headers?.[key];
  return Array.isArray(value) ? value[0] : typeof value === 'string' ? value : undefined;
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_BODY_BYTES) throw new Error('request too large');
    chunks.push(buffer);
  }
  if (bytes === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const flag = (value) => TRUTHY.has(String(value ?? '').toLowerCase());

function writeText(response, status, text) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(text);
}

function asciiFallback(filename, sessionId) {
  if (ASCII_ONLY.test(filename)) return filename;
  return fallbackMarkdownFilename(sessionId);
}

// ------------------------------------------------------------------ handler

/**
 * Create the `/api/md-export` HTTP handler.
 * @param {{requestRejection: (request: import('node:http').IncomingMessage, peer?: unknown) => (401|403|503|undefined), onError?: (error: unknown) => void}} options
 */
export function createMdExportHandler({ requestRejection, onError = () => {} }) {
  return async function handle(request, response, peer) {
    // Exact webServer routes run before the authenticated /api prefix.
    const rejection = requestRejection(request, peer);
    if (rejection !== undefined) {
      writeText(response, rejection, rejection === 401 ? 'unauthorized' : rejection === 503 ? 'service unavailable' : 'forbidden');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      writeText(response, 405, 'method not allowed');
      return;
    }

    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      let body = {};
      if (request.method === 'POST') {
        try {
          body = await readJsonBody(request);
        } catch {
          writeText(response, 400, 'invalid JSON body');
          return;
        }
      }
      const sessionId = String(url.searchParams.get('sessionId') ?? body.sessionId ?? '');
      if (!sessionId) {
        writeText(response, 400, 'sessionId is required');
        return;
      }

      const file = findSessionFile(sessionId);
      if (file === null) {
        writeText(response, 404, `session log not found: ${sessionId}`);
        return;
      }

      const opts = {
        tools: flag(url.searchParams.get('tools') ?? body.tools),
        reasoning: flag(url.searchParams.get('reasoning') ?? body.reasoning),
        injected: flag(url.searchParams.get('injected') ?? body.injected),
        system: flag(url.searchParams.get('system') ?? body.system),
        h1: flag(url.searchParams.get('h1') ?? body.h1),
      };

      const log = readSessionLog(file);
      if (log.header === null || log.header.id !== sessionId) {
        writeText(response, 500, 'session log header does not match the requested session');
        return;
      }

      // Metadata URL reflects the origin of this export request.
      const host = headerValue(request.headers, 'host');
      const forwarded = headerValue(request.headers, 'x-forwarded-proto')
        ?.split(',')[0].trim().toLowerCase();
      const proto = forwarded === 'http' || forwarded === 'https'
        ? forwarded : request.socket?.encrypted ? 'https' : 'http';
      const origin = host ? `${proto}://${host}` : null;

      // The save picker needs a filename without rendering the transcript.
      if (flag(url.searchParams.get('meta') ?? body.meta)) {
        const metaTitle = extractTitle(log.events);
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(JSON.stringify({
          sessionId,
          title: metaTitle,
          filename: markdownFilename(log.header, metaTitle),
          model: extractModel(log.events).model,
          createdAt: log.header.createdAt ?? null,
          version: log.version,
        }));
        return;
      }

      const { markdown, title } = renderMarkdown(log, opts, { origin });
      const filename = markdownFilename(log.header, title);
      const fallback = asciiFallback(filename, sessionId);

      response.writeHead(200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'X-Dsh-Filename': encodeURIComponent(filename),
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(markdown);
    } catch (error) {
      onError(error);
      writeText(response, 500, `markdown export failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

function connectionRejection(ctx, request, peer) {
  if (typeof ctx.connection.requestRejection === 'function') {
    return ctx.connection.requestRejection(request);
  }
  if (peer !== undefined) {
    return peer?.signal?.aborted ? 401 : undefined;
  }
  if (typeof ctx.bail === 'function') {
    const authRequest = {
      headers: request.headers ?? {},
      method: request.method,
      url: new URL(request.url ?? '/', 'http://dsh.invalid'),
      transport: 'http',
      socket: request.socket,
    };
    const admission = ctx.bail('webserver/authorize', authRequest, 'required');
    if (admission !== undefined) {
      if (admission.kind === 'deny') return admission.status;
      if (admission.peer === undefined) return 503;
      return admission.peer.signal?.aborted ? 401 : undefined;
    }
  }
  if (typeof ctx.connection.admit === 'function') {
    const admission = ctx.connection.admit(request);
    return 'rejection' in admission ? admission.rejection : undefined;
  }
  return 503;
}

/**
 * Register the export route on the DSH Cordis context.
 * @param {object} ctx
 */
export function apply(ctx) {
  // Report an unsupported runtime when the plugin loads.
  if (!hasZstdSupport()) {
    ctx.logger?.warn?.(new Error(
      `md-export: this runtime (Node ${process.version}) has no zstd support in node:zlib, `
      + 'so DSH session logs cannot be read. Node 22.15+ is required.',
    ));
  }

  const handler = createMdExportHandler({
    requestRejection: (request, peer) => connectionRejection(ctx, request, peer),
    onError: (error) => ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error))),
  });
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: MD_EXPORT_PATH, auth: 'required', handler }),
    'md-export: Markdown download route',
  );
}
