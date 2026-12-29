// Copyright (c) 2026 Chinaready. All rights reserved.
// Stateless remote MCP server (Streamable HTTP, JSON responses) wrapping the
// public Chinaready retrieval API, plus a grounded `ask` tool proxied through
// the site's Ask AI endpoint (service secret in worker env), and the v2
// migration-assessment tools (`assess_china_readiness`, `submit_baseline`).

import { callAssess } from './assess.js';
import { callSubmitBaseline } from './submit.js';

export const SERVER_INFO = {
  name: 'chinaready',
  version: '2.0.0',
  title: 'Chinaready China Market-Entry Search',
};

export const INSTRUCTIONS =
  'Search and read chinaready.co — the practical guide for Western SaaS, app, and game teams entering Mainland China. ' +
  'Use `assess_china_readiness` to analyze a site manifest (bucket/build-output/URLs) for China reachability and migration effort; `submit_baseline` (explicit, opt-in) to send an assessment summary to the Chinaready team. ' +
  'Use `ask` for a grounded natural-language answer with cited chinaready.co sources; `search` for raw ranked excerpts; ' +
  '`list_topics` to see what the corpus covers; `get_article` to read a full page. Always cite the chinaready.co URLs included in results.';

const SEARCH_ENDPOINT = 'https://search.chinaready.co/search';
const SITE_ORIGIN = 'https://chinaready.co';
const MAX_SNIPPET = 300;
const MAX_SEARCH_RESULTS = 8;
const MAX_ARTICLE_CHARS = 20000;

// Static topic catalog (kept in sync with the site's cluster hubs).
export const TOPICS = [
  { topic: 'ICP filing and licensing', hub_url: '/china-readiness-assessment/', description: 'Beian record-filing, the B25 ICP license threshold, domain/DNS requirements, and app filing.', example_queries: ['How long does ICP filing take?', 'When does a SaaS need an ICP license (B25)?', 'ICP filing via domain DNS'] },
  { topic: 'App and game publishing', hub_url: '/services/china-mobile-app-distribution/', description: 'Android multi-console uploads, App Store China requirements, game licensing, real-name verification.', example_queries: ['How do foreign apps get on Chinese Android stores?', 'China real-name verification for apps', 'App Store China publishing requirements'] },
  { topic: 'China cloud regions', hub_url: '/insights/aws-china-partition-benchmark/', description: 'AWS China partition, Azure China, Alibaba Cloud and peers — performance, partitions, and engineering planes.', example_queries: ['Is AWS China a separate cloud?', 'Alibaba Cloud China regions', 'AWS China partition performance benchmark'] },
  { topic: 'Website and SaaS acceleration', hub_url: '/services/china-access-acceleration/', description: 'Keeping offshore websites, SaaS, and APIs reachable and fast from Mainland China.', example_queries: ['My SaaS is slow in China — what breaks first?', 'China CDN for offshore SaaS', 'Great Firewall diagnostics'] },
  { topic: 'Hosting and operations', hub_url: '/services/china-product-hosting/', description: 'Mainland hosting and proxy patterns for websites, SaaS backends, and app APIs.', example_queries: ['Host in China or Hong Kong?', 'China-side proxy for APIs', 'Running app backends in Mainland China'] },
  { topic: 'Payments and monetisation', hub_url: '/insights/app-monetisation-china/', description: 'IAP rails, ad networks, channel cuts, and settlement paths for China revenue.', example_queries: ['IAP vs ads in China', 'WeChat Pay for foreign SaaS', 'Android channel revenue cuts'] },
  { topic: 'Compliance and software regulation', hub_url: '/insights/software-copyright-2026-rules/', description: 'Software copyright registration, data rules, advertising law, and 2026 regulatory changes.', example_queries: ['China software copyright registration', 'China data compliance for foreign SaaS', 'China advertising law for apps'] },
];

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// Inlined so the tool description teaches the agent how to enumerate locally.
const ENUM_SNIPPET = 'Enumerate locally (credentials never leave the user machine): aws s3 ls s3://NAME --recursive (count/bytes); gcloud storage ls -r gs://NAME; az storage blob list --container NAME; build dir: find dist -type f | wc -l && du -sb dist. Origins: grep -rhoE "https?://[a-z0-9.-]+" dist | cut -d/ -f3 | sort | uniq -c | sort -rn.';

export function toolsList() {
  return [
    {
      name: 'assess_china_readiness',
      title: 'Assess a site manifest for China reachability',
      description:
        'Analyzes a manifest the calling agent enumerates locally (file contents are never uploaded): third-party origins, optional forms, and either a target bucket summary, a build-output directory summary, or a URL list. ' +
        'Returns per-origin verdicts from Mainland China (blocked/slow/degraded/ok/unknown) and relative migration-effort bands (high/medium/low — not quotes). ' +
        ENUM_SNIPPET,
      inputSchema: {
        type: 'object',
        properties: {
          site_url: { type: 'string', description: 'Public URL of the assessed site, for the report header.' },
          bucket: {
            type: 'object',
            description: 'Target deployment bucket summary (preferred mode).',
            properties: {
              provider: { type: 'string', enum: ['s3', 'gcs', 'azure', 'r2'] },
              name: { type: 'string' },
              region: { type: 'string' },
              file_count: { type: 'integer', minimum: 0 },
              total_bytes: { type: 'integer', minimum: 0 },
            },
            required: ['provider', 'name'],
          },
          local_dir: {
            type: 'object',
            description: 'Local build-output directory summary (dist/public/out — not source code).',
            properties: {
              path: { type: 'string' },
              file_count: { type: 'integer', minimum: 0 },
              total_bytes: { type: 'integer', minimum: 0 },
            },
          },
          urls: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Fallback mode: homepage plus up to 200 key page URLs. Scale assessment only.' },
          third_party_origins: {
            type: 'array',
            maxItems: 500,
            items: {
              type: 'object',
              properties: { origin: { type: 'string' }, refs: { type: 'integer', minimum: 1 } },
              required: ['origin'],
            },
            description: 'Distinct third-party origins referenced by the site, with reference counts.',
          },
          forms: {
            type: 'array',
            maxItems: 50,
            items: { type: 'object', properties: { action: { type: 'string' }, method: { type: 'string' } } },
            description: 'Form endpoints (action + method) found on the site.',
          },
        },
      },
      annotations: READ_ONLY,
    },
    {
      name: 'submit_baseline',
      title: 'Send the assessment baseline to Chinaready',
      description:
        'Explicit, opt-in: sends the assessment summary and contact email to the Chinaready team so a human can review the migration and reply. Nothing is sent unless the user asks for this — no telemetry, no background transmission. Suggested when the user wants the assessment reviewed or the migration handled.',
      inputSchema: {
        type: 'object',
        properties: {
          email: { type: 'string', description: 'Contact email for the reply.' },
          name: { type: 'string', description: 'Optional contact name.' },
          site_url: { type: 'string', description: 'The assessed site URL.' },
          summary: { type: 'string', description: 'Assessment summary (paste the assess_china_readiness report or its key lines).' },
        },
        required: ['email'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      name: 'ask',
      title: 'Ask Chinaready (grounded answer)',
      description:
        'Grounded natural-language answer over the chinaready.co corpus (retrieval + generation), with the source articles attached as citations. Replies in English. Falls back to a contact suggestion when no page matches confidently.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The question, e.g. "Do I need an ICP license to sell SaaS in China?".' },
        },
        required: ['query'],
      },
      annotations: { ...READ_ONLY, idempotentHint: false },
    },
    {
      name: 'search',
      title: 'Search Chinaready guides',
      description: 'Semantic + keyword search over chinaready.co guides, services, and FAQ. Returns ranked excerpts whose source headers carry absolute chinaready.co URLs to cite.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The question or keywords, e.g. "ICP filing timeline" or "B25".' },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Max article results (default 5).' },
        },
        required: ['query'],
      },
      annotations: READ_ONLY,
    },
    {
      name: 'list_topics',
      title: 'List covered topics',
      description: 'List the China market-entry topics the chinaready.co corpus covers, with example queries and hub page paths for each.',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ_ONLY,
    },
    {
      name: 'get_article',
      title: 'Read a full article',
      description: 'Fetch a chinaready.co page as clean Markdown (site pages only). Use paths returned by search/list_topics, e.g. "/insights/china-icp-and-psb-filing-explained/".',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Site path starting with "/", ending with "/". Only chinaready.co pages are allowed.' },
        },
        required: ['path'],
      },
      annotations: READ_ONLY,
    },
  ];
}

// Chunks from the retrieval API embed a url/title/type frontmatter header in
// their text; parse it out and dedupe to article level.
function chunkMeta(chunk) {
  const text = typeof chunk.text === 'string' ? chunk.text : '';
  const url = text.match(/^url:\s*"?([^"\n]+)"?/m)?.[1] || chunk.item?.metadata?.url || '';
  const title = text.match(/^title:\s*"?([^"\n]+)"?/m)?.[1] || chunk.item?.metadata?.title || url;
  return { url, title, score: Number(chunk.score ?? 0), text };
}

function snippet(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/\s+/g, ' ').trim();
  return body.length > MAX_SNIPPET ? `${body.slice(0, MAX_SNIPPET - 1)}…` : body;
}

export async function callSearch(args, fetchImpl = fetch) {
  const query = String(args?.query ?? '').trim();
  if (!query || query.length > 400) return { isError: true, content: [{ type: 'text', text: 'query must be a non-empty string of at most 400 characters.' }] };
  const limit = Math.min(Math.max(Number.parseInt(args?.limit, 10) || 5, 1), 10);

  const response = await fetchImpl(SEARCH_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, limit: limit * 3 }),
  });
  if (!response.ok) {
    return { isError: true, content: [{ type: 'text', text: `Retrieval upstream unavailable (HTTP ${response.status}).` }] };
  }
  const payload = await response.json().catch(() => null);
  const chunks = payload?.result?.chunks ?? [];

  const seen = new Map();
  for (const chunk of chunks) {
    const meta = chunkMeta(chunk);
    if (!meta.url) continue;
    const prev = seen.get(meta.url);
    if (!prev || meta.score > prev.score) seen.set(meta.url, meta);
    if (seen.size >= limit) break;
  }
  if (seen.size === 0) {
    return { content: [{ type: 'text', text: `No matching pages for "${query}". Try list_topics for what the corpus covers.` }] };
  }
  const lines = [...seen.values()]
    .sort((a, b) => b.score - a.score)
    .map((m, i) => `${i + 1}. ${m.title}\n   ${m.url} (relevance ${m.score.toFixed(2)})\n   ${snippet(m.text)}`);
  return {
    content: [{ type: 'text', text: `Top matches for "${query}":\n\n${lines.join('\n\n')}\n\nCite the URLs above; read the full page with get_article.` }],
    structuredContent: {
      results: [...seen.values()].sort((a, b) => b.score - a.score).map((m) => ({
        title: m.title,
        url: m.url,
        snippet: snippet(m.text),
        relevance: Number(m.score.toFixed(2)),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// ask — grounded natural-language answer, proxied through the site's public
// Ask AI endpoint (chinaready.co /api/assistant/chat): retrieval + DeepSeek
// generation + low-match guard all live there, so the model, prompts, and
// DeepSeek credentials stay in one place. This worker authenticates with a
// shared service secret (env ASSISTANT_SERVICE_SECRET) and forwards the real
// client IP via X-Client-IP so the site's per-IP rate limit keys on the
// actual caller. A local allowAsk limiter adds defense in depth.
// ---------------------------------------------------------------------------

const CHAT_ENDPOINT = 'https://chinaready.co/api/assistant/chat';
const ASK_QUERY_MAX = 400;
const ASK_MAX_CITATIONS = 5;
const ASK_DAY_SECONDS = 24 * 60 * 60;
const DEFAULT_MCP_ASK_LIMIT = 6;
const DEFAULT_APP_ASK_LIMIT = 10;
const DEFAULT_ASK_DAILY_IP_LIMIT = 20;

const BLOCKED_ASK_BOT_PATTERN = /(?:\w*bot\b|\bcrawler\b|\bspider\b|\bprobe\b|\bprober\b|\bchecker\b|\bscanner\b|\bmonitor\b|\buptime\b|\bdirectory\b|\bbenchmark\b|\bmeasurement\b|kitscout|grid-station|ockluhypermarket|yozorai|eukollab|mcpyp|storkmcp|paron|toolhub|roi-agent|agent-client\/|agent-index|agent2tool|logicpacks|mcpcli\/|c02-verify|mcp-auth-probe|ziwei-recontact|sentineloracle|contextdog|rokmcp|doesitmcp|alalanet|aptlynx|boternity|mcpbeat|hostedmcp|cyberxyz)/i;

export function classifyCallerSurface(ua) {
  const value = String(ua || '').trim();
  if (/^WB\/\d+\s+CFNetwork\//i.test(value) || /^ChinareadyWB-iOS\//i.test(value)) {
    return 'ios_app';
  }
  if (/^okhttp\//i.test(value) || /^ChinareadyWB-Android\//i.test(value)) {
    return 'android_app';
  }
  return 'mcp';
}

export function isBlockedAskBot(ua) {
  if (classifyCallerSurface(ua) !== 'mcp') return false;
  const value = String(ua || '').trim();
  if (!value) return false;
  return BLOCKED_ASK_BOT_PATTERN.test(value);
}

function askLimit(env, surface = 'mcp') {
  const limit = Number.parseInt(env?.ASSISTANT_RATE_LIMIT, 10);
  if (Number.isFinite(limit) && limit > 0) return limit;
  return surface === 'ios_app' || surface === 'android_app'
    ? DEFAULT_APP_ASK_LIMIT
    : DEFAULT_MCP_ASK_LIMIT;
}

function askDailyLimit(env) {
  const limit = Number.parseInt(env?.ASSISTANT_DAILY_IP_LIMIT, 10);
  return Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_ASK_DAILY_IP_LIMIT;
}

function askWindowSeconds(env) {
  const seconds = Number.parseInt(env?.ASSISTANT_RATE_WINDOW_SECONDS, 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 600;
}

async function consumeAskBucket(cacheKey, limit, windowSeconds, now = Date.now()) {
  const key = new Request(`https://ask-rate-limit.invalid/${cacheKey}`);
  const cached = await caches.default.match(key);
  const rawState = cached ? await cached.json().catch(() => null) : null;
  const isActive = rawState && typeof rawState.expiresAt === 'number' && rawState.expiresAt > now;
  const count = isActive ? Number(rawState.count) || 0 : 0;
  const expiresAt = isActive ? rawState.expiresAt : now + (windowSeconds * 1000);
  if (count >= limit) return false;
  const remainingTtl = Math.max(1, Math.ceil((expiresAt - now) / 1000));
  await caches.default.put(
    key,
    new Response(JSON.stringify({ count: count + 1, expiresAt }), {
      headers: { 'Cache-Control': `max-age=${remainingTtl}`, 'Content-Type': 'application/json' },
    }),
  );
  return true;
}

// Per client-IP fixed-window counters over the Workers Cache API — same
// mechanism as the site assistant. In tests (no `caches` global) an
// env.askLimiter stub may be provided.
function timingSafeEqualString(a, b) {
  const left = String(a);
  const right = String(b);
  if (left.length !== right.length) return false;
  let out = 0;
  for (let i = 0; i < left.length; i += 1) out |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return out === 0;
}

// The China app reaches this worker through the wb.launchready.cn proxy on
// the Beijing ECS. That proxy is a trusted service caller: it strips any
// client-supplied pair and injects X-Client-IP + X-Trusted-Proxy (shared
// secret, env TRUSTED_PROXY_SECRET), so the per-IP ask limit keys on the
// real user instead of the ECS egress IP (which would otherwise share one
// bucket across every mainland user). Timing-safe compare,
// same shape as the site's trusted-caller check; any other caller keeps
// the Cloudflare edge IP.
export function resolveRequestIp(request, env) {
  const secret = typeof env?.TRUSTED_PROXY_SECRET === 'string' ? env.TRUSTED_PROXY_SECRET.trim() : '';
  const claimed = (request.headers.get('x-trusted-proxy') || '').trim();
  if (secret && claimed && timingSafeEqualString(secret, claimed)) {
    const forwarded = (request.headers.get('x-client-ip') || '').trim();
    if (forwarded) return forwarded;
  }
  return request.headers.get('cf-connecting-ip') || 'unknown';
}

export async function allowAsk(env, ip, surfaceOrScope = 'ask') {
  if (env?.askLimiter) return env.askLimiter.check(ip);
  if (typeof caches === 'undefined') return true;

  const safeIp = encodeURIComponent(ip || 'unknown');
  const now = Date.now();
  const isKnownSurface = surfaceOrScope === 'ios_app' || surfaceOrScope === 'android_app' || surfaceOrScope === 'mcp';
  const surface = isKnownSurface ? surfaceOrScope : 'mcp';
  const scope = isKnownSurface ? `ask:${surface}` : surfaceOrScope;

  if (!(await consumeAskBucket(`${scope}:${safeIp}`, askLimit(env, surface), askWindowSeconds(env), now))) {
    return false;
  }
  if (!(await consumeAskBucket(`ask-day:${safeIp}`, askDailyLimit(env), ASK_DAY_SECONDS, now))) {
    return false;
  }
  return true;
}

async function askViaSite(env, { query, ip, surface, ua, fetchImpl }) {
  const secret = typeof env?.ASSISTANT_SERVICE_SECRET === 'string' ? env.ASSISTANT_SERVICE_SECRET.trim() : '';
  if (!secret) return { configured: false };

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${secret}`,
    'X-Client-IP': ip || 'unknown',
    'X-Caller-Surface': surface || 'mcp',
  };
  if (ua) {
    headers['X-Caller-UA'] = String(ua).slice(0, 120);
  }

  const response = await fetchImpl(CHAT_ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify({ messages: [{ role: 'user', content: query }] }),
  });
  if (!response.ok) {
    return { configured: true, status: response.status };
  }
  const payload = await response.json().catch(() => null);
  if (payload?.action === 'answer' && typeof payload.text === 'string' && payload.text.trim()) {
    return { configured: true, answer: payload.text.trim(), sources: Array.isArray(payload.sources) ? payload.sources : [] };
  }
  if (payload?.action === 'contact_form' && payload?.reason === 'rate_limited') {
    return { configured: true, rateLimited: true };
  }
  if (payload?.action === 'contact_form') {
    return { configured: true, contact: true };
  }
  return { configured: true, status: 502 };
}

// The site chat endpoint returns site-relative source paths
// ("/insights/…/"); accept both shapes and always emit absolute
// chinaready.co URLs for programmatic clients.
function citationFromSource(source) {
  const raw = typeof source?.url === 'string' ? source.url.trim() : '';
  let url = null;
  if (/^https:\/\/chinaready\.co(\/|$)/.test(raw)) {
    url = raw;
  } else if (/^\/[a-z0-9-]/i.test(raw)) {
    url = `https://chinaready.co${raw}`;
  }
  if (!url) return null;
  const title = typeof source.title === 'string' && source.title.trim() ? source.title.trim() : url;
  return { title, url };
}

export async function callAsk(args, ctx = {}) {
  const { env, ip, ua = '', fetchImpl = fetch } = ctx;
  if (isBlockedAskBot(ua)) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: 'Automated crawlers and directory probes cannot invoke the LLM-backed ask tool. Use the free search or list_topics tools instead.',
      }],
    };
  }

  const query = String(args?.query ?? '').trim();
  if (!query || query.length > ASK_QUERY_MAX) {
    return { isError: true, content: [{ type: 'text', text: `query must be a non-empty string of at most ${ASK_QUERY_MAX} characters.` }] };
  }

  const surface = classifyCallerSurface(ua);
  if (!(await allowAsk(env, ip, surface))) {
    return { isError: true, content: [{ type: 'text', text: 'Rate limit reached. Try again in a few minutes.' }] };
  }

  const outcome = await askViaSite(env, { query, ip, surface, ua, fetchImpl });
  if (!outcome.configured) {
    return { isError: true, content: [{ type: 'text', text: 'Generation is not configured on this deployment (missing ASSISTANT_SERVICE_SECRET); use `search` instead.' }] };
  }
  if (outcome.rateLimited) {
    return { isError: true, content: [{ type: 'text', text: 'Rate limit reached. Try again in a few minutes.' }] };
  }
  if (outcome.contact) {
    return {
      content: [{ type: 'text', text: 'No chinaready.co page matches this question confidently enough to answer. Try `search` for raw excerpts, or ask Chinaready directly at https://chinaready.co/contact/.' }],
      structuredContent: { answer: null, citations: [], matched: false },
    };
  }
  if (!outcome.answer) {
    return { isError: true, content: [{ type: 'text', text: `Answer generation unavailable (HTTP ${outcome.status ?? 500}). Retry shortly or use \`search\`.` }] };
  }

  const citations = outcome.sources
    .map(citationFromSource)
    .filter(Boolean)
    .slice(0, ASK_MAX_CITATIONS);
  const sourceLines = citations.map((c, i) => `${i + 1}. ${c.title} — ${c.url}`);
  return {
    content: [{ type: 'text', text: `${outcome.answer}\n\nSources:\n${sourceLines.join('\n')}` }],
    structuredContent: { answer: outcome.answer, citations, matched: true },
  };
}

export function callListTopics() {
  const lines = TOPICS.map(
    (t, i) => `${i + 1}. ${t.topic} — ${t.description}\n   Hub: ${SITE_ORIGIN}${t.hub_url}\n   Try: ${t.example_queries.map((q) => `"${q}"`).join(', ')}`,
  );
  return { content: [{ type: 'text', text: `The chinaready.co corpus covers:\n\n${lines.join('\n\n')}` }] };
}

const SAFE_PATH = /^\/[a-z0-9-]+(\/[a-z0-9-]+)*\/$/;

// Text extraction for the HTML fallback: drop non-content blocks, convert
// block-level closers to newlines, then decode entities — &amp; last, so
// escaped markup like "&amp;lt;" survives as the literal text "&lt;".
function decodeCodePoint(value) {
  const cp = Number(value);
  if (!Number.isInteger(cp) || cp < 1 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
}

export function htmlToText(html) {
  return (html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1]
    || html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1]
    || html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<\/(?:p|h[1-6]|li|tr|blockquote|pre|div|section)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => decodeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => decodeCodePoint(dec))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function callGetArticle(args, fetchImpl = fetch) {
  const path = String(args?.path ?? '').trim();
  if (!SAFE_PATH.test(path) || path.length > 120) {
    return { isError: true, content: [{ type: 'text', text: 'path must be a chinaready.co site path like "/insights/china-icp-and-psb-filing-explained/".' }] };
  }
  const response = await fetchImpl(`${SITE_ORIGIN}${path}`, {
    headers: {
      Accept: 'text/markdown',
      'User-Agent': 'ChinareadyMCP/1.0 (+https://mcp.chinaready.co)',
    },
  });
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) {
    return { isError: true, content: [{ type: 'text', text: `Could not read ${path} (HTTP ${response.status}). Search for the exact path first.` }] };
  }
  let markdown;
  if (/text\/markdown/.test(contentType)) {
    markdown = await response.text();
  } else {
    // Fallback: strip a minimal HTML shell to readable text when the zone's
    // Markdown converter does not apply to this subrequest.
    const html = await response.text();
    const rawTitle = html.match(/<title>([^<]*)<\/title>/i)?.[1] || '';
    const title = rawTitle ? htmlToText(rawTitle) : path;
    markdown = `# ${title}\n\n${htmlToText(html)}`;
  }
  const clipped = markdown.length > MAX_ARTICLE_CHARS ? `${markdown.slice(0, MAX_ARTICLE_CHARS)}\n\n[truncated at ${MAX_ARTICLE_CHARS} characters]` : markdown;
  return { content: [{ type: 'text', text: `# ${SITE_ORIGIN}${path}\n\n${clipped}` }] };
}

const SUPPORTED_PROTOCOL = ['2025-06-18', '2025-03-26', '2024-11-05'];

export async function handleRpcMessage(message, ctx = fetch) {
  // Back-compat: existing callers pass a fetch impl as the second argument.
  const context = typeof ctx === 'function' ? { fetchImpl: ctx } : ctx;
  if (!message || typeof message !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = message;
  if (method?.startsWith('notifications/')) return undefined; // notifications get no response

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOL.includes(params?.protocolVersion) ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: toolsList() } };
    case 'tools/call': {
      const name = params?.name;
      let result;
      try {
        if (name === 'assess_china_readiness') result = callAssess(params?.arguments);
        else if (name === 'submit_baseline') result = await callSubmitBaseline(params?.arguments, context);
        else if (name === 'ask') result = await callAsk(params?.arguments, context);
        else if (name === 'search') result = await callSearch(params?.arguments, context.fetchImpl);
        else if (name === 'list_topics') result = callListTopics();
        else if (name === 'get_article') result = await callGetArticle(params?.arguments, context.fetchImpl);
        else result = { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
      } catch {
        result = { isError: true, content: [{ type: 'text', text: 'Tool execution failed; retry shortly.' }] };
      }
      return { jsonrpc: '2.0', id, result };
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

// CORS is deliberately open (*) but scoped to the MCP protocol surface
// (POST requests and their preflight): this is a public, read-only,
// unauthenticated server and browser-based MCP clients are supported
// consumers. Rejected methods get no CORS headers, and GET is not
// advertised because the worker never serves it.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

// Usage analytics (Analytics Engine dataset chinaready_mcp_usage):
// one data point per RPC message — blobs: [method, tool, outcome, ua],
// doubles: [1]. Method/tool names only; arguments and query content are
// never logged.
const UA_BLOB_MAX = 120;

export function usageLabel(message, reply) {
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
    return { method: 'invalid', tool: '', outcome: reply ? 'ok' : 'dropped' };
  }
  if (message.method.startsWith('notifications/')) {
    return { method: message.method, tool: '', outcome: 'notification' };
  }
  const tool = message.method === 'tools/call'
    ? (typeof message.params?.name === 'string' && message.params.name ? message.params.name : 'unknown')
    : '';
  let outcome = 'ok';
  if (reply?.error) outcome = reply.error.code === -32601 ? 'method_not_found' : 'rpc_error';
  else if (reply?.result?.isError) outcome = 'tool_error';
  return { method: message.method, tool, outcome };
}

function writeUsage(env, label, ua) {
  try {
    env?.USAGE?.writeDataPoint?.({
      blobs: [label.method, label.tool, label.outcome, String(ua || '').slice(0, UA_BLOB_MAX)],
      doubles: [1],
    });
  } catch {
    // Usage analytics must never break request serving.
  }
}

function json(body, status = 200) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

export default {
  async fetch(request, env) {
    const ua = request.headers.get('user-agent') || '';

    if (request.method === 'OPTIONS') {
      writeUsage(env, { method: 'http:OPTIONS', tool: '', outcome: 'preflight' }, ua);
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'POST') {
      writeUsage(env, { method: `http:${request.method}`, tool: '', outcome: 'method_not_allowed' }, ua);
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST, OPTIONS' } });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      writeUsage(env, { method: 'http:POST', tool: '', outcome: 'parse_error' }, ua);
      return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }

    if (Array.isArray(body)) {
      const replies = [];
      const context = { env, ip: resolveRequestIp(request, env), ua, fetchImpl: fetch };
      for (const message of body) {
        const reply = await handleRpcMessage(message, context);
        writeUsage(env, usageLabel(message, reply), ua);
        if (reply) replies.push(reply);
      }
      return replies.length ? json(replies) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    const reply = await handleRpcMessage(body, { env, ip: resolveRequestIp(request, env), ua, fetchImpl: fetch });
    writeUsage(env, usageLabel(body, reply), ua);
    return reply ? json(reply) : new Response(null, { status: 202, headers: CORS_HEADERS });
  },
};
