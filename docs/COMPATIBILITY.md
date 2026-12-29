# DSH compatibility review

Reviewed on 2026-10-21 against official `dsh-v0.2.1-rc.2`
(`687f282e8625c6b8d11ff58211a90524be2e4317`), also the upstream `master` head
at review time, and compared with `dsh-v0.2.0-rc.2`. Runtime checks use the
installed 0.2.1-rc.2 desktop App's built modules, not the older local source
checkout. The [official releases](https://github.com/deepseek-ai/deepseek-harness/releases)
identify the reviewed release.

## 0.2.2-rc.1 runtime check

On 2026-11-09, the integration check below passed against modules extracted from the installed 0.2.2-rc.1 desktop App. The installed client bundle retains the session header utilities slot and module loader. The desktop save dialog was not exercised. The range at that review ended before 0.2.2-rc.2; see the subsequent review below.

## 0.2.2-rc.3 runtime check

On 2026-11-17, the integration check passed against modules extracted from the
installed 0.2.2-rc.3 desktop App (build commit
`6b729fedde0c8fd03af7afdf5a711aa64fe87c3b`). The real compatibility gate accepts
0.2.2-rc.2 and 0.2.2-rc.3, and rejects 0.2.2-rc.4 and stable 0.2.2 with the updated
range. Host activation, authentication, trust checks, exports and route lifecycle
all passed. The installed client retains the session header utilities slot and
closure-factory loader, and the current stored session format is still v4.
The desktop save dialog was not exercised. The range at that review ended before
0.2.2-rc.4; see the subsequent review below.

## 0.2.2-rc.5 runtime check

On 2026-11-29, the integration check passed against modules extracted from the
installed 0.2.2-rc.5 desktop App. It exercised host activation, authentication,
trust checks, exports, route lifecycle and the updated compatibility boundary.
The installed client retains the header utilities slot and module loader, and
the stored session format version remains v4. The desktop save dialog was not
exercised. The range at that review ended before 0.2.2-rc.6; see the subsequent
review below.

## 0.3.0-rc.5 runtime check

On 2026-12-24, the integration check passed against modules extracted from the
installed 0.3.0-rc.5 desktop App. In 0.3.0-rc.5, `connection.requestRejection()`
was replaced by `webServer` route `auth: 'required'` (`webserver/authorize`)
and `connection.admit()`, with token/cookie auth split into
`@deepseek-ai/dsh-host-authentication-token`. The host plugin now registers its
route with `auth: 'required'` and falls back through `webserver/authorize` and
`connection.admit()` while keeping 0.2.x `connection.requestRejection()`. On the
client side, `@deepseek-ai/dsh-client-runtime` was removed in favor of
`@deepseek-ai/dsh-client-locale` and `@deepseek-ai/dsh-client-ui-slots`; the
header utilities slot (`conversation.session.header.utilities`), closure-factory
loader, `Toast`, `IconCheckOutlineRegular`, and JSONL v4 session persistence
remain compatible. The desktop save dialog was not exercised. The range at that
review ended before 0.3.0-rc.6; see the subsequent review below.

## 0.4.0-rc.2 runtime check

On 2026-12-29, the integration check passed against modules extracted from the
installed 0.4.0-rc.2 desktop App with no host or client code changes required.
`webServer` route authorization, `dsh-host-authentication-token`, the
`conversation.session.header.utilities` slot, `__ModuleLoader__`, `Toast`,
`IconCheckOutlineRegular`, `data-composer-card`, and JSONL v4 session
persistence remain compatible. The desktop save dialog was not exercised. The
range ends before 0.4.0-rc.3; later versions need review.

## Interfaces checked

| Interface | Finding and project behavior |
|---|---|
| Host activation | `webRuntime` was removed. `webStartup` remains a flag provider; the plugin now requires `webServer` and `connection`, available in both reviewed versions. |
| Request admission | Exact routes precede the `/api` prefix. The plugin calls `connection.requestRejection(request)` before reading request bodies or logs, preserving host 401/403 behavior. |
| Trust and TLS | Connection owns bind-address trust, port-less trusted authorities, default-port normalization, Origin checks and browser cookies. The plugin no longer duplicates these rules. TLS sockets also supply the default protocol for exported source URLs. |
| Proxy prefixes | The host RPC client sends document-relative API URLs. The export button now does the same for metadata and Markdown, retaining a prefix such as `/ui/`. The proxy must strip that prefix before forwarding to DSH. |
| Compatibility metadata | 0.2.1+ prioritizes `engines.dsh` and includes prereleases. The package now declares `>=0.2.0-rc.2 <0.4.0-rc.3`; later versions require another review. |
| Client loading and UI | The closure-factory loader, `slots`/`locale`, session header utilities slot with `sessionId`, injected `t`, and the optional Toast properties used here remain available. |
| Stored sessions | Current format remains v4. Generation basenames, JSONL session header, finalized user/assistant messages and tool results used by this renderer remain compatible. Existing v0/v3 support is retained. |

Source references at the reviewed tag:

- [Web startup](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/bundle/web-app/src/startup.ts) and [Web runtime](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/bundle/web-app/src/index.ts).
- [Connection admission](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/client/connection/src/rpc-host.ts), [trust policy](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/client/connection/src/api-request-trust.ts), and [relative RPC routes](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/client/connection/src/client/rpc.ts).
- [Plugin compatibility gate](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/boot/app-boot/src/plugin-compatibility.ts).
- [Session event definitions](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/core/session/src/types.ts) and [physical JSONL encoding](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.2/packages/session/session-persistence-jsonl/src/format.ts).

## Validation

`npm test` needs no DSH installation. It covers host composition and admission
decision forwarding, rendering, compression, root and prefixed browser requests,
client save interactions, the CLI and installation behavior.

The separate integration check needs built DSH modules and their dependencies:

```sh
DSH_RUNTIME_ROOT=/absolute/path/to/built/dsh npm run test:compat
```

The directory must contain `node_modules/@deepseek-ai/cordis`,
`dsh-client-connection` and `dsh-app-boot`, with their built `lib/index.js`
entries and dependencies. An Electron `app.asar` must first be extracted to a
temporary directory; ordinary Node cannot import its virtual paths.

The check loads the actual Cordis plugin and Connection service, creates
synthetic compressed sessions, and uses an in-memory credential provider. It
exercises the real login-token/cookie exchange, unauthenticated and cross-site
rejections, trusted authority ports, listener bind address, HTTPS, Markdown and
metadata, dependency withdrawal/remounting, route disposal and the declared
version range. It opens no network port and reads no personal session or credential.

0.2.0-rc.2 was verified before this review; its retained service methods were
checked in source. Real-runtime integration has also been run against 0.2.2-rc.1, 0.2.2-rc.3, 0.2.2-rc.5, 0.3.0-rc.5 and 0.4.0-rc.2.
The test does not automate the desktop save dialog or a deployed reverse proxy;
client save behavior and URL prefix resolution are covered by browser mocks.

## Installation

Run `./install.sh` to replace the profile's installed package, then restart DSH
and hard-refresh the browser. Updating this checkout does not change an already
installed tarball or the running host process. The installer does not restart DSH.
