/**
 * Session events to English Markdown: Metadata, Conversation and References.
 * Demote message headings outside code fences; deduplicate normalized references
 * in first-appearance order. UI localization belongs to lib/client.js.
 */

const ROLE_USER = '### 🧑‍💻 User';
const ROLE_ASSISTANT = '### 🤖 Assistant';

// ------------------------------------------------------------------ text helpers

const textOf = (blocks) =>
  (blocks ?? [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text ?? '')
    .join('')
    .trim();

const pad2 = (n) => String(n).padStart(2, '0');

/** Local timestamp with timezone offset, e.g. `2026-10-02 13:29:56 -07:00`. */
export function formatLocalTime(ms) {
  if (!ms) return 'unknown';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return 'unknown';

  const totalOffsetMinutes = -date.getTimezoneOffset();
  const sign = totalOffsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(totalOffsetMinutes);
  const offset = `${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`;

  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  return `${day} ${clock} ${offset}`;
}

/** Strip `**` emphasis outside inline code spans so demoted headings form one bold span. */
function withoutEmphasis(content) {
  const strip = (chunk) => chunk.split('**').join('');
  let result = '';
  let cursor = 0;
  while (cursor < content.length) {
    const open = content.indexOf('`', cursor);
    if (open === -1) return result + strip(content.slice(cursor));
    let ticks = 1;
    while (content[open + ticks] === '`') ticks++;

    // Per CommonMark, a code span closes on the next run of the exact same length.
    let search = open + ticks;
    let close = -1;
    while (search < content.length) {
      const hit = content.indexOf('`', search);
      if (hit === -1) break;
      let run = 1;
      while (content[hit + run] === '`') run++;
      if (run === ticks) {
        close = hit;
        break;
      }
      search = hit + run;
    }

    if (close === -1) {
      result += strip(content.slice(cursor, open)) + content.slice(open, open + ticks);
      cursor = open + ticks;
    } else {
      result += strip(content.slice(cursor, open)) + content.slice(open, close + ticks);
      cursor = close + ticks;
    }
  }
  return result;
}

/** Demote `# Heading` to `**Heading**`; leave all other lines unchanged. */
function demoteHeadingLine(line) {
  const match = /^#{1,6}[ \t]+(.*)$/.exec(line);
  if (match === null) return line;
  const title = withoutEmphasis(match[1]).trim();
  return title === '' ? line : `**${title}**`;
}

/**
 * Demote Markdown headings to bold so message bodies do not compete with the
 * generated `##` / `###` outline. Fenced code blocks (` ``` ` and `~~~`) are
 * preserved byte for byte; per CommonMark, a closing fence uses the same
 * character, at least the opening length, and no trailing info string.
 */
export function stripHashes(text) {
  if (text === null || text === undefined) return '';
  const lines = String(text).split('\n');
  const output = [];
  let openFence = null;

  for (const line of lines) {
    if (openFence === null) {
      const fence = /^[ \t]*(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        openFence = { char: fence[1][0], length: fence[1].length };
        output.push(line);
      } else {
        output.push(demoteHeadingLine(line));
      }
      continue;
    }
    output.push(line);
    const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close !== null && close[1][0] === openFence.char && close[1].length >= openFence.length) {
      openFence = null;
    }
  }
  return output.join('\n');
}

/**
 * Source-attribution parameters removed when normalizing reference URLs.
 * Only include attribution parameters whose removal preserves the resource identity.
 */
const ATTRIBUTION_PARAMS = [
  // Marketing attribution (UTM family and common extensions)
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id', 'utm_name',
  // Ad platform click identifiers
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'msclkid', 'twclid', 'igshid', 'yclid', 'ttclid', 'li_fat_id',
  // Email and affiliate tracking
  'mc_cid', 'mc_eid', 'mkt_tok', '_openstat', 'wickedid',
  // On-site referral markers
  'spm', 'scm', 'ref', 'ref_src', 'referrer', 'source', 'from', 'feature',
];

/** Strip fragments, attribution parameters and trailing slashes; degrade cleanly on invalid URLs. */
export function normalizeRefUrl(rawUrl) {
  if (!rawUrl) return '';
  const text = String(rawUrl).trim();
  if (text === '') return '';
  try {
    const url = new URL(text);
    url.hash = '';
    for (const param of ATTRIBUTION_PARAMS) url.searchParams.delete(param);
    const rendered = url.toString();
    return rendered.endsWith('/') && !rendered.endsWith('://') ? rendered.slice(0, -1) : rendered;
  } catch {
    return text.split('#')[0].trim().replace(/\/+$/, '');
  }
}

/** Format one reference entry: `- [n] [title](url)`, falling back to a self-link. */
export function formatRefLine(num, title, url) {
  const link = normalizeRefUrl(url);
  const label = String(title ?? '').trim();
  const labelled = label !== '' && label !== link && label !== url;

  if (labelled && link !== '') return `- [${num}] [${label}](${link})`;
  if (link !== '') return `- [${num}] [${link}](${link})`;
  return `- [${num}] ${labelled ? label : 'unknown'}`;
}

/** Exclude loopback addresses from References. */
function isInternalUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0'
      || /^127\./.test(host);
  } catch {
    return false;
  }
}

/** Deduplicated reference set numbered by Map insertion (first-appearance) order. */
class ReferenceCollector {
  constructor() {
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  add(title, url) {
    const key = normalizeRefUrl(url);
    if (key === '' || isInternalUrl(key)) return;

    const label = String(title ?? '').trim();
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      // Backfill a label if the first occurrence was unlabelled.
      if (existing === '' && label !== '') this.entries.set(key, label);
      return;
    }
    this.entries.set(key, label);
  }

  render() {
    if (this.entries.size === 0) return [];
    const lines = ['### References', ''];
    let num = 1;
    for (const [url, title] of this.entries) lines.push(formatRefLine(num++, title, url));
    lines.push('');
    return lines;
  }
}

/** Inline Markdown link with bounded label length to avoid catastrophic backtracking. */
const MARKDOWN_LINK = /\[([^\]]{0,300})\]\((https?:\/\/[^)\s]+)\)/g;
/** Bare URL not preceded by `(`, `<`, or a word character. */
const BARE_URL = /(?<![(<\w])(https?:\/\/[^\s<>()"'，。；：！？、…“”‘’《》【】]+)/g;

/**
 * Mask Markdown link spans before scanning bare URLs to avoid double-counting.
 * Register both match types in their original text order.
 */
function collectLinks(text, refs) {
  if (!text) return;

  const links = [];
  let masked = text;
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    links.push({ index: match.index, title: match[1], url: match[2] });
    const start = match.index;
    masked = masked.slice(0, start) + ' '.repeat(match[0].length) + masked.slice(start + match[0].length);
  }

  for (const match of masked.matchAll(BARE_URL)) {
    // Strip trailing sentence punctuation from bare URLs; keep explicit Markdown targets intact.
    links.push({ index: match.index, title: '', url: match[1].replace(/[.,;:!?]+$/, '') });
  }
  links.sort((a, b) => a.index - b.index);
  for (const link of links) refs.add(link.title, link.url);
}

// ------------------------------------------------------------------ events -> turns

/**
 * @param {object[]} events
 * @param {{injected?: boolean, system?: boolean, tools?: boolean, reasoning?: boolean}} opts
 */
export function buildTurns(events, opts = {}) {
  const turns = [];
  const refs = new ReferenceCollector();
  let current = null;
  const toolIndex = new Map();   // callId -> tool record (populated when tools=true)
  const toolNames = new Map();   // callId -> tool name (always populated for References)

  const ensure = () => {
    if (current === null) {
      current = { human: null, assistant: [], reasoning: [], tools: [], injected: [], system: [], aborted: false };
      turns.push(current);
    }
    return current;
  };

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    switch (event.type) {
      case 'user/message': {
        const kind = data.source?.kind;
        const text = textOf(data.content);
        if (kind === 'user') {
          current = { human: text, assistant: [], reasoning: [], tools: [], injected: [], system: [], aborted: false };
          turns.push(current);
          // Call ids are session-wide; delayed results can arrive in a later turn.
        } else if (opts.injected && text) {
          ensure().injected.push({ kind: kind ?? 'unknown', text });
        }
        break;
      }
      case 'system/message': {
        const text = textOf(data.message?.content);
        if (opts.system && text) ensure().system.push(text);
        break;
      }
      case 'assistant/message': {
        const turn = ensure();
        const textParts = [];
        for (const block of data.message?.content ?? []) {
          if (block?.type === 'text' && block.text?.trim()) {
            turn.assistant.push(block.text.trim());
            textParts.push(block.text);
          } else if (block?.type === 'reasoning' && opts.reasoning && block.text?.trim()) {
            turn.reasoning.push(block.text.trim());
          } else if (block?.type === 'tool-call') {
            // Always record call names so References can recognize web search/fetch results.
            if (block.id) toolNames.set(block.id, block.name ?? 'tool');
            if (opts.tools) {
              const record = { name: block.name ?? 'tool', arguments: block.arguments ?? '', result: null, isError: false };
              turn.tools.push(record);
              if (block.id) toolIndex.set(block.id, record);
            }
          }
        }
        // Collect links from assistant prose regardless of --tools/--reasoning flags.
        collectLinks(textParts.join('\n\n'), refs);
        break;
      }
      case 'tool/result': {
        // v4 places ids/flags on the message; v0/v3 wrap the body in tool-result.
        const message = data.message ?? {};
        const blocks = Array.isArray(message.content) ? message.content.filter(Boolean) : [];
        const wrapped = blocks.filter((block) => block.type === 'tool-result');

        const callId = message.toolCallId
          ?? wrapped[0]?.toolCallId
          ?? message.source?.callId
          ?? data.toolCallId;
        const body = wrapped.length
          ? wrapped.map((block) => textOf(block.content)).filter(Boolean).join('\n\n')
          : textOf(blocks);
        const isError = Boolean(message.isError ?? wrapped.some((block) => block.isError));

        const name = callId ? toolNames.get(callId) : undefined;
        if (opts.tools) {
          const record = callId ? toolIndex.get(callId) : null;
          if (record) {
            record.result = body;
            record.isError = isError;
          } else {
            ensure().tools.push({ name: '(unmatched tool result)', arguments: '', result: body, isError });
          }
        }
        // Search/fetch result links also contribute references.
        if (name === 'web_search' || name === 'web_fetch') collectLinks(body, refs);
        break;
      }
      case 'turn/end': {
        if (data.reason?.kind === 'aborted') ensure().aborted = true;
        break;
      }
      default:
        break;
    }
  }
  return { turns, refs };
}

// ------------------------------------------------------------------ metadata

/** Latest non-empty title; a session may acquire or change its title after creation. */
export function extractTitle(events) {
  let title = null;
  for (const event of events) {
    if (event?.type === 'session/title' && event.data?.title) title = event.data.title;
  }
  return title;
}

/** First configured model from `request/header` events. */
export function extractModel(events) {
  for (const event of events) {
    if (event?.type !== 'request/header') continue;
    const config = event.data?.header?.config;
    if (config?.model) return { model: config.model, provider: config.provider ?? null };
  }
  return { model: null, provider: null };
}

// ------------------------------------------------------------------ rendering

/**
 * @param {{header: object|null, events: object[]}} log
 * @param {object} opts
 * @param {{origin?: string|null}} meta
 * @returns {{markdown: string, turnCount: number, referenceCount: number, title: string|null}}
 */
export function renderMarkdown({ header, events }, opts = {}, meta = {}) {
  const title = extractTitle(events);
  const { turns, refs } = buildTurns(events, opts);
  const real = turns.filter((t) => t.human !== null);
  const { model } = extractModel(events);

  const out = [];

  if (opts.h1 && title) {
    out.push(`# ${title}`, '');
  }

  out.push('## Metadata', '');
  out.push(`- **Model:** \`${model ?? 'unknown'}\``);
  out.push(`- **Time:** ${formatLocalTime(header?.createdAt)}`);
  if (header?.id) out.push(`- **Session:** \`${header.id}\``);
  if (header?.cwd) out.push(`- **Workspace:** \`${header.cwd}\``);
  if (meta.origin) out.push(`- **URL:** ${meta.origin}`);
  out.push('');

  out.push('## Conversation', '');

  for (const turn of real) {
    if (turn.human !== null) {
      out.push(ROLE_USER, '', stripHashes(turn.human), '');
    }

    if (opts.injected) {
      for (const item of turn.injected) {
        out.push(`**(Injected · ${item.kind})**`, '', stripHashes(item.text), '');
      }
    }
    if (opts.system) {
      for (const text of turn.system) {
        out.push('**(System prompt)**', '', stripHashes(text), '');
      }
    }

    const hasAssistant = turn.assistant.length > 0
      || (opts.reasoning && turn.reasoning.length > 0)
      || (opts.tools && turn.tools.length > 0);
    if (!hasAssistant) continue;

    out.push(ROLE_ASSISTANT, '');

    if (opts.reasoning && turn.reasoning.length > 0) {
      out.push('#### 🤔 Thought Process', '', stripHashes(turn.reasoning.join('\n\n')), '');
      out.push('#### 💡 Response', '');
    }

    if (turn.assistant.length > 0) {
      out.push(stripHashes(turn.assistant.join('\n\n')), '');
    }

    if (opts.tools && turn.tools.length > 0) {
      out.push(`<details><summary>Tool calls (${turn.tools.length})</summary>`, '');
      turn.tools.forEach((tool, n) => {
        out.push(`##### ${n + 1}. \`${tool.name}\``, '');
        if (tool.arguments) out.push(fence(tool.arguments, 'json'), '');
        if (tool.result !== null) {
          out.push(tool.isError ? '**Result (error)**' : '**Result**', '', fence(tool.result), '');
        }
      });
      out.push('</details>', '');
    }

    if (turn.aborted) out.push('> ⚠️ This turn was interrupted', '');
  }

  out.push(...refs.render());

  return {
    // Structural spacing is controlled above; global blank-line collapsing would alter code/tool blocks.
    markdown: `${out.join('\n').trimEnd()}\n`,
    turnCount: real.length,
    referenceCount: refs.size,
    title,
  };
}

/** Pick a backtick fence longer than any run contained in `text`. */
function fence(text, lang = '') {
  let f = '```';
  while (text.includes(f)) f += '`';
  return `${f}${lang}\n${text}\n${f}`;
}

/** Maximum stem length for title-based filenames. */
const MAX_FILENAME_STEM = 80;
/** Short-id length used in untitled fallback filenames (after stripping `session-`). */
const SHORT_ID_LENGTH = 8;

/** Derive a stable short identifier from a session id. */
export function shortSessionId(sessionId) {
  return String(sessionId ?? 'session').replace(/^session-/, '').slice(0, SHORT_ID_LENGTH);
}

/** Untitled fallback filename, e.g. `dsh-1a2b3c4d.md`. */
export function fallbackMarkdownFilename(sessionId) {
  return `dsh-${shortSessionId(sessionId)}.md`;
}

/**
 * Sanitize a conversation title into `<title>.md`, falling back to
 * `fallbackMarkdownFilename()` when the title is empty after cleaning.
 */
export function markdownFilename(header, title) {
  const cleaned = (title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FILENAME_STEM)
    // Do not leave a dangling high surrogate at the filename length limit.
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/[.\s]+$/, '')
    .trim();
  return cleaned ? `${cleaned}.md` : fallbackMarkdownFilename(header?.id);
}
