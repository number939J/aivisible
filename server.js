/**
 * AIvisible — AI Search Optimization (GEO/AEO) Grader
 * Free, open scanner that grades any URL on how well it's optimized
 * for AI answer engines (ChatGPT, Claude, Perplexity, Google AI Overviews).
 *
 * Run: npm install && npm start  →  http://localhost:3000
 */

const express = require('express');
const cheerio = require('cheerio');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(__dirname, { index: 'index.html' }));

// ---------------------------------------------------------------- utilities

const SCANNER_UA =
  'Mozilla/5.0 (compatible; AIvisibleBot/1.0; +https://aivisible.app) AppleWebKit/537.36';

async function fetchWithTimeout(url, ms = 12000, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const started = Date.now();
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': SCANNER_UA, Accept: 'text/html,*/*' },
      ...opts,
    });
    const elapsed = Date.now() - started;
    return { res, elapsed };
  } finally {
    clearTimeout(t);
  }
}

function normalizeUrl(input) {
  let u = String(input || '').trim();
  if (!u) throw new Error('No URL provided');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  const parsed = new URL(u);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http/https supported');
  // basic SSRF guard
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '[::1]'
  ) {
    throw new Error('That host is not scannable.');
  }
  return parsed;
}

const clamp = (n, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(n)));

function makeCheck(label, status, detail) {
  return { label, status, detail }; // status: pass | warn | fail | info
}

// ------------------------------------------------------- AI crawler roster

const AI_BOTS = [
  { bot: 'GPTBot', engine: 'OpenAI (ChatGPT training)' },
  { bot: 'OAI-SearchBot', engine: 'OpenAI (ChatGPT Search)' },
  { bot: 'ChatGPT-User', engine: 'OpenAI (live browsing)' },
  { bot: 'ClaudeBot', engine: 'Anthropic (Claude)' },
  { bot: 'Claude-User', engine: 'Anthropic (Claude live fetch)' },
  { bot: 'anthropic-ai', engine: 'Anthropic (legacy)' },
  { bot: 'PerplexityBot', engine: 'Perplexity' },
  { bot: 'Perplexity-User', engine: 'Perplexity (live fetch)' },
  { bot: 'Google-Extended', engine: 'Google (Gemini grounding)' },
  { bot: 'Applebot-Extended', engine: 'Apple Intelligence' },
  { bot: 'Amazonbot', engine: 'Amazon (Alexa/Rufus)' },
  { bot: 'CCBot', engine: 'Common Crawl (feeds many LLMs)' },
  { bot: 'meta-externalagent', engine: 'Meta AI' },
  { bot: 'Bytespider', engine: 'ByteDance' },
];

/** Tiny robots.txt evaluator: is `bot` allowed to fetch "/"? */
function botAllowed(robotsTxt, bot) {
  if (!robotsTxt) return { allowed: true, explicit: false };
  const lines = robotsTxt.split(/\r?\n/);
  const groups = []; // {agents:[], rules:[{type, path}]}
  let cur = null;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || cur.rules.length) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
    } else if ((key === 'disallow' || key === 'allow') && cur) {
      cur.rules.push({ type: key, path: val });
    }
  }
  const botLc = bot.toLowerCase();
  let group =
    groups.find((g) => g.agents.some((a) => a === botLc)) ||
    groups.find((g) => g.agents.some((a) => a !== '*' && botLc.includes(a))) ||
    groups.find((g) => g.agents.includes('*'));
  if (!group) return { allowed: true, explicit: false };
  const explicit = group.agents.includes(botLc);
  // longest-match wins, Allow beats Disallow on tie
  let best = null;
  for (const r of group.rules) {
    if (!r.path) {
      if (r.type === 'disallow' && !best) best = { type: 'allow', len: 0 };
      continue;
    }
    const matches = '/'.startsWith(r.path.replace(/\*$/, '')) || r.path === '/' || r.path === '/*';
    if (matches) {
      const len = r.path.length;
      if (!best || len > best.len || (len === best.len && r.type === 'allow')) {
        best = { type: r.type, len };
      }
    }
  }
  return { allowed: !best || best.type === 'allow', explicit };
}

// -------------------------------------------------------------- analyzers

function analyzeCrawlerAccess({ robotsTxt, robotsStatus, metaRobots, xRobotsTag }) {
  const checks = [];
  let score = 0;

  if (robotsStatus === 404 || robotsStatus === null) {
    checks.push(
      makeCheck(
        'robots.txt',
        robotsStatus === 404 ? 'warn' : 'fail',
        robotsStatus === 404
          ? 'No robots.txt found — AI crawlers default to full access, but you have zero crawl-budget control.'
          : 'robots.txt could not be fetched.'
      )
    );
    score += robotsStatus === 404 ? 50 : 30;
  } else {
    checks.push(makeCheck('robots.txt', 'pass', 'robots.txt is present and parseable.'));
    score += 10;
  }

  let allowedCount = 0;
  const blocked = [];
  for (const { bot, engine } of AI_BOTS) {
    const { allowed } = botAllowed(robotsTxt, bot);
    if (allowed) allowedCount++;
    else blocked.push(`${bot} (${engine})`);
  }
  const ratio = allowedCount / AI_BOTS.length;
  score += ratio * 60;
  if (blocked.length === 0) {
    checks.push(
      makeCheck(
        'AI crawler allowlist',
        'pass',
        `All ${AI_BOTS.length} major AI crawlers (GPTBot, ClaudeBot, PerplexityBot, Google-Extended…) can access this page.`
      )
    );
  } else if (ratio >= 0.6) {
    checks.push(
      makeCheck('AI crawler allowlist', 'warn', `Blocked for: ${blocked.join(', ')}. Each block removes you from that engine's retrieval index.`)
    );
  } else {
    checks.push(
      makeCheck('AI crawler allowlist', 'fail', `Most AI crawlers are blocked (${blocked.length}/${AI_BOTS.length}): ${blocked.join(', ')}.`)
    );
  }

  const noindex = /noindex/i.test(metaRobots || '') || /noindex/i.test(xRobotsTag || '');
  const noai = /noai|noimageai/i.test(metaRobots || '') || /noai/i.test(xRobotsTag || '');
  if (noindex) {
    checks.push(makeCheck('Indexability directives', 'fail', 'noindex directive detected — this page is invisible to both classic SERPs and AI retrieval.'));
  } else if (noai) {
    checks.push(makeCheck('Indexability directives', 'warn', 'A "noai" directive was detected. Some engines honor it and will skip your content.'));
    score += 15;
  } else {
    checks.push(makeCheck('Indexability directives', 'pass', 'No noindex / noai directives — page is eligible for AI retrieval and citation.'));
    score += 30;
  }

  return { score: clamp(score), checks };
}

function analyzeStructuredData($, html) {
  const checks = [];
  let score = 0;

  const ldBlocks = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).contents().text());
      ldBlocks.push(parsed);
    } catch {
      ldBlocks.push(null);
    }
  });
  const types = new Set();
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(collect);
    if (node['@type']) [].concat(node['@type']).forEach((t) => types.add(String(t)));
    if (node['@graph']) collect(node['@graph']);
    Object.values(node).forEach((v) => {
      if (typeof v === 'object') collect(v);
    });
  };
  ldBlocks.forEach(collect);
  const invalid = ldBlocks.filter((b) => b === null).length;

  if (ldBlocks.length === 0) {
    checks.push(makeCheck('JSON-LD structured data', 'fail', 'No schema.org JSON-LD found. Structured data is the highest-leverage signal for entity extraction and knowledge-graph grounding.'));
  } else {
    score += 30;
    checks.push(
      makeCheck('JSON-LD structured data', invalid ? 'warn' : 'pass',
        `${ldBlocks.length} JSON-LD block(s) found${invalid ? ` (${invalid} failed to parse — fix the JSON)` : ''}. Types: ${[...types].slice(0, 8).join(', ') || 'none detected'}.`)
    );
    if (invalid) score -= 8;
  }

  const has = (t) => [...types].some((x) => x.toLowerCase() === t.toLowerCase());
  const highValue = [
    ['FAQPage', 18, 'FAQPage schema is gold for answer engines — Q&A pairs map 1:1 to user prompts.'],
    ['Article|NewsArticle|BlogPosting', 12, 'Article-type schema gives engines headline, author and dates for citation.'],
    ['Organization|LocalBusiness', 10, 'Organization schema anchors your brand entity in knowledge graphs.'],
    ['BreadcrumbList', 6, 'Breadcrumbs expose site hierarchy to crawlers.'],
    ['HowTo', 8, 'HowTo schema structures step-by-step content for direct answers.'],
    ['WebSite', 4, 'WebSite schema (with SearchAction) aids sitelinks and entity resolution.'],
    ['Person', 4, 'Person schema strengthens author E-E-A-T attribution.'],
  ];
  for (const [pattern, pts, why] of highValue) {
    const found = pattern.split('|').some(has);
    if (found) {
      score += pts;
      checks.push(makeCheck(`${pattern.split('|')[0]} schema`, 'pass', why));
    }
  }
  if (types.size === 0 && ldBlocks.length === 0) {
    const hasMicrodata = /itemscope|itemprop/i.test(html);
    if (hasMicrodata) {
      score += 12;
      checks.push(makeCheck('Microdata fallback', 'warn', 'Inline microdata detected. It works, but JSON-LD is the format AI pipelines parse most reliably.'));
    }
  }

  const og = $('meta[property^="og:"]').length;
  const tw = $('meta[name^="twitter:"]').length;
  if (og >= 3) {
    score += 8;
    checks.push(makeCheck('Open Graph metadata', 'pass', `${og} OG tags found — clean titles/descriptions for link unfurling and snippet generation.`));
  } else {
    checks.push(makeCheck('Open Graph metadata', og ? 'warn' : 'fail', og ? 'Partial OG coverage. Add og:title, og:description, og:image.' : 'No Open Graph tags.'));
    score += og ? 4 : 0;
  }
  if (tw >= 2) score += 4;

  return { score: clamp(score), checks, schemaTypes: [...types] };
}

function analyzeContentStructure($) {
  const checks = [];
  let score = 0;

  const h1s = $('h1').length;
  if (h1s === 1) {
    score += 20;
    checks.push(makeCheck('H1 heading', 'pass', 'Exactly one H1 — unambiguous topical anchor for parsers.'));
  } else if (h1s === 0) {
    checks.push(makeCheck('H1 heading', 'fail', 'No H1 found. Engines lose the primary topic signal.'));
  } else {
    score += 8;
    checks.push(makeCheck('H1 heading', 'warn', `${h1s} H1s found — multiple H1s dilute the topical anchor.`));
  }

  const hCounts = [1, 2, 3, 4, 5, 6].map((i) => $(`h${i}`).length);
  const totalSubheads = hCounts[1] + hCounts[2] + hCounts[3];
  if (totalSubheads >= 3) {
    score += 20;
    checks.push(makeCheck('Heading hierarchy', 'pass', `${totalSubheads} subheadings (H2–H4) — content is chunked for passage-level retrieval and embeddings.`));
  } else if (totalSubheads >= 1) {
    score += 10;
    checks.push(makeCheck('Heading hierarchy', 'warn', 'Sparse subheadings. AI retrieval is passage-based — more H2/H3 chunking improves citability.'));
  } else {
    checks.push(makeCheck('Heading hierarchy', 'fail', 'No H2–H4 subheadings. Unchunked walls of text retrieve poorly.'));
  }

  const semantic = ['main', 'article', 'section', 'nav', 'header', 'footer', 'aside'].filter((t) => $(t).length > 0);
  if (semantic.length >= 4) {
    score += 20;
    checks.push(makeCheck('Semantic HTML5', 'pass', `Uses <${semantic.join('>, <')}> — boilerplate vs. content is machine-separable.`));
  } else if (semantic.length >= 2) {
    score += 12;
    checks.push(makeCheck('Semantic HTML5', 'warn', `Only <${semantic.join('>, <')}> found. Add <main>/<article> so extractors can isolate the content body.`));
  } else {
    checks.push(makeCheck('Semantic HTML5', 'fail', 'Div-soup markup. Content extractors must guess what the page body is.'));
  }

  const lists = $('ul, ol').length;
  const tables = $('table').length;
  if (lists + tables >= 2) {
    score += 15;
    checks.push(makeCheck('Lists & tables', 'pass', `${lists} list(s), ${tables} table(s) — structured facts are the easiest format for LLMs to quote verbatim.`));
  } else if (lists + tables === 1) {
    score += 8;
    checks.push(makeCheck('Lists & tables', 'warn', 'Minimal structured formatting. Lists and comparison tables get lifted into AI answers disproportionately often.'));
  } else {
    checks.push(makeCheck('Lists & tables', 'info', 'No lists or tables found — fine for some page types, but structured facts boost answer inclusion.'));
    score += 4;
  }

  const paras = $('p').toArray().map((p) => $(p).text().trim()).filter((t) => t.length > 0);
  const longParas = paras.filter((t) => t.split(/\s+/).length > 120).length;
  if (paras.length >= 3 && longParas === 0) {
    score += 15;
    checks.push(makeCheck('Paragraph chunking', 'pass', 'Paragraphs are concise — ideal token-window-friendly chunks for RAG pipelines.'));
  } else if (paras.length >= 3) {
    score += 8;
    checks.push(makeCheck('Paragraph chunking', 'warn', `${longParas} very long paragraph(s). Split >120-word blocks; retrieval works on passages, not pages.`));
  } else {
    score += paras.length * 3;
    checks.push(makeCheck('Paragraph chunking', 'warn', 'Very little paragraph copy detected in the raw HTML.'));
  }

  const dls = $('dl').length + $('blockquote').length;
  if (dls > 0) score += 10;

  return { score: clamp(score), checks };
}

function analyzeAnswerReadiness($, bodyText) {
  const checks = [];
  let score = 0;
  const words = bodyText.split(/\s+/).filter(Boolean).length;

  if (words >= 600) {
    score += 20;
    checks.push(makeCheck('Content depth', 'pass', `~${words.toLocaleString()} words of server-rendered copy — enough surface area for multiple retrievable passages.`));
  } else if (words >= 200) {
    score += 12;
    checks.push(makeCheck('Content depth', 'warn', `~${words} words. Thin pages rarely win citations; aim for comprehensive topical coverage.`));
  } else {
    checks.push(makeCheck('Content depth', 'fail', `Only ~${words} words found in raw HTML. If content is client-rendered (JS), most AI crawlers never see it — they don't execute JavaScript.`));
  }

  const headings = $('h1, h2, h3, h4').toArray().map((h) => $(h).text().trim());
  const questionHeads = headings.filter((t) => /^(who|what|when|where|why|how|which|can|does|do|is|are|should)\b/i.test(t) || t.endsWith('?'));
  if (questionHeads.length >= 2) {
    score += 20;
    checks.push(makeCheck('Question-form headings', 'pass', `${questionHeads.length} headings mirror natural-language queries (e.g. "${questionHeads[0].slice(0, 60)}") — direct prompt-to-passage alignment.`));
  } else if (questionHeads.length === 1) {
    score += 12;
    checks.push(makeCheck('Question-form headings', 'warn', 'Only one question-style heading. Phrasing H2s as the questions users ask is core AEO.'));
  } else {
    checks.push(makeCheck('Question-form headings', 'fail', 'No question-form headings. Answer engines match prompts to passages — give them questions to match.'));
  }

  const firstPara = $('p').toArray().map((p) => $(p).text().trim()).find((t) => t.split(/\s+/).length >= 15);
  if (firstPara && firstPara.split(/\s+/).length <= 60) {
    score += 15;
    checks.push(makeCheck('Direct-answer lead', 'pass', 'Opens with a concise, self-contained paragraph — a liftable "snippet-ready" answer.'));
  } else if (firstPara) {
    score += 8;
    checks.push(makeCheck('Direct-answer lead', 'warn', 'Lead paragraph is long. Front-load a 40–60 word direct answer (the "inverted pyramid" pattern).'));
  } else {
    checks.push(makeCheck('Direct-answer lead', 'fail', 'No substantive lead paragraph detected in raw HTML.'));
  }

  const text = bodyText.toLowerCase();
  const hasFaq = /frequently asked|faq/i.test(text) || $('[class*="faq" i], [id*="faq" i]').length > 0;
  if (hasFaq) {
    score += 15;
    checks.push(makeCheck('FAQ content', 'pass', 'FAQ section detected — Q&A pairs are the most directly reusable unit for answer engines.'));
  } else {
    checks.push(makeCheck('FAQ content', 'info', 'No FAQ section. Adding 3–5 real user questions (with FAQPage schema) is a quick AEO win.'));
  }

  const stats = (bodyText.match(/\d+([.,]\d+)?\s?(%|percent|million|billion|k\b|x\b)|\$\s?\d/gi) || []).length;
  if (stats >= 5) {
    score += 15;
    checks.push(makeCheck('Citable data points', 'pass', `${stats} statistics/figures found. LLMs preferentially cite sources with concrete numbers.`));
  } else if (stats >= 1) {
    score += 8;
    checks.push(makeCheck('Citable data points', 'warn', `Only ${stats} numeric data point(s). Original stats and benchmarks earn citations.`));
  } else {
    checks.push(makeCheck('Citable data points', 'fail', 'No statistics or figures detected — nothing concrete for an AI to quote.'));
  }

  const hasSummary = /tl;dr|key takeaways|in summary|at a glance|quick answer/i.test(text);
  if (hasSummary) {
    score += 15;
    checks.push(makeCheck('TL;DR / key takeaways', 'pass', 'Summary block detected — pre-digested takeaways are extraction magnets.'));
  } else {
    checks.push(makeCheck('TL;DR / key takeaways', 'info', 'No TL;DR or key-takeaways block. Summaries near the top get lifted into AI answers.'));
  }

  return { score: clamp(score), checks, words };
}

function analyzeEEAT($, html, schemaTypes) {
  const checks = [];
  let score = 0;

  const authorMeta = $('meta[name="author"]').attr('content');
  const authorSchema = /"author"/i.test(html);
  const byline = $('[class*="author" i], [rel="author"], [itemprop="author"]').length > 0;
  if (authorSchema || authorMeta || byline) {
    score += 25;
    checks.push(makeCheck('Author attribution', 'pass', `Author signals present${authorMeta ? ` (meta: ${authorMeta})` : ''} — named expertise is a core E-E-A-T input.`));
  } else {
    checks.push(makeCheck('Author attribution', 'fail', 'No author markup found. Anonymous content scores poorly on Experience/Expertise signals.'));
  }

  const datePublished = /"datePublished"|article:published_time|<time[\s>]/i.test(html);
  const dateModified = /"dateModified"|article:modified_time/i.test(html);
  if (datePublished && dateModified) {
    score += 25;
    checks.push(makeCheck('Freshness signals', 'pass', 'Published + modified dates exposed — engines can verify recency before citing.'));
  } else if (datePublished || dateModified) {
    score += 15;
    checks.push(makeCheck('Freshness signals', 'warn', 'Only one date signal found. Expose both datePublished and dateModified in schema.'));
  } else {
    checks.push(makeCheck('Freshness signals', 'fail', 'No machine-readable dates. Undated content gets discounted for time-sensitive queries.'));
  }

  const links = $('a[href]').toArray().map((a) => $(a).attr('href') || '');
  const aboutContact = links.some((h) => /about|contact|team/i.test(h));
  if (aboutContact) {
    score += 20;
    checks.push(makeCheck('About / contact transparency', 'pass', 'About or contact pages linked — entity verifiability supports Trust.'));
  } else {
    checks.push(makeCheck('About / contact transparency', 'warn', 'No about/contact links detected on this page.'));
    score += 5;
  }

  const external = links.filter((h) => /^https?:\/\//i.test(h)).length;
  if (external >= 3) {
    score += 15;
    checks.push(makeCheck('Outbound citations', 'pass', `${external} external links — sourcing your claims mirrors how trustworthy content behaves.`));
  } else {
    score += external * 4;
    checks.push(makeCheck('Outbound citations', external ? 'warn' : 'info', external ? 'Few outbound references.' : 'No outbound references found on this page.'));
  }

  if ((schemaTypes || []).some((t) => /Organization|Person|LocalBusiness/i.test(t))) {
    score += 15;
    checks.push(makeCheck('Entity schema', 'pass', 'Organization/Person schema present — your brand resolves to a knowledge-graph entity.'));
  } else {
    checks.push(makeCheck('Entity schema', 'warn', 'No Organization or Person schema — engines must infer who is behind the content.'));
  }

  return { score: clamp(score), checks };
}

function analyzeTechnical({ parsedUrl, mainStatus, elapsed, $, html, llmsStatus, sitemapStatus, headers }) {
  const checks = [];
  let score = 0;

  if (parsedUrl.protocol === 'https:') {
    score += 10;
    checks.push(makeCheck('HTTPS', 'pass', 'Served over HTTPS.'));
  } else {
    checks.push(makeCheck('HTTPS', 'fail', 'Not HTTPS — most AI crawlers deprioritize or skip insecure origins.'));
  }

  if (elapsed < 1200) {
    score += 15;
    checks.push(makeCheck('Server response time', 'pass', `First byte + body in ${elapsed} ms — well within crawler timeout budgets.`));
  } else if (elapsed < 3500) {
    score += 8;
    checks.push(makeCheck('Server response time', 'warn', `${elapsed} ms response. Slow origins burn crawl budget and risk fetch timeouts.`));
  } else {
    checks.push(makeCheck('Server response time', 'fail', `${elapsed} ms — many AI fetchers abandon requests this slow.`));
  }

  const title = $('title').first().text().trim();
  if (title && title.length >= 15 && title.length <= 70) {
    score += 12;
    checks.push(makeCheck('Title tag', 'pass', `"${title.slice(0, 70)}" (${title.length} chars) — descriptive and within range.`));
  } else if (title) {
    score += 6;
    checks.push(makeCheck('Title tag', 'warn', `Title is ${title.length} chars (ideal 15–70). It's often quoted verbatim in AI citations.`));
  } else {
    checks.push(makeCheck('Title tag', 'fail', 'Missing <title>.'));
  }

  const desc = $('meta[name="description"]').attr('content');
  if (desc && desc.length >= 70 && desc.length <= 165) {
    score += 10;
    checks.push(makeCheck('Meta description', 'pass', `${desc.length}-char description — a ready-made summary for snippet generation.`));
  } else if (desc) {
    score += 5;
    checks.push(makeCheck('Meta description', 'warn', `Description is ${desc.length} chars (ideal 70–165).`));
  } else {
    checks.push(makeCheck('Meta description', 'fail', 'No meta description.'));
  }

  if ($('link[rel="canonical"]').length) {
    score += 8;
    checks.push(makeCheck('Canonical URL', 'pass', 'Canonical tag present — no duplicate-content ambiguity for indexers.'));
  } else {
    checks.push(makeCheck('Canonical URL', 'warn', 'No canonical tag.'));
  }

  if ($('html').attr('lang')) {
    score += 5;
    checks.push(makeCheck('Language declaration', 'pass', `lang="${$('html').attr('lang')}" declared.`));
  } else {
    checks.push(makeCheck('Language declaration', 'warn', 'No lang attribute on <html>.'));
  }

  if (llmsStatus === 200) {
    score += 15;
    checks.push(makeCheck('llms.txt', 'pass', '/llms.txt found — the emerging standard for handing LLMs a curated map of your best content. Genuinely cutting-edge.'));
  } else {
    checks.push(makeCheck('llms.txt', 'info', 'No /llms.txt. It\'s an emerging spec (llmstxt.org): a markdown index that tells LLMs what matters on your site. Easy differentiator.'));
  }

  if (sitemapStatus === 200) {
    score += 10;
    checks.push(makeCheck('XML sitemap', 'pass', '/sitemap.xml found — full URL inventory for crawlers.'));
  } else {
    checks.push(makeCheck('XML sitemap', 'warn', 'No /sitemap.xml at the default location.'));
  }

  const imgs = $('img').toArray();
  const withAlt = imgs.filter((i) => ($(i).attr('alt') || '').trim().length > 0).length;
  if (imgs.length === 0) {
    score += 5;
    checks.push(makeCheck('Image alt text', 'info', 'No images on this page.'));
  } else if (withAlt / imgs.length >= 0.8) {
    score += 8;
    checks.push(makeCheck('Image alt text', 'pass', `${withAlt}/${imgs.length} images have alt text — multimodal models read these.`));
  } else {
    score += 3;
    checks.push(makeCheck('Image alt text', 'warn', `Only ${withAlt}/${imgs.length} images have alt text.`));
  }

  // SSR content ratio — JS-rendered sites are invisible to most AI crawlers
  const textLen = $('body').text().replace(/\s+/g, ' ').trim().length;
  const ratio = html.length ? textLen / html.length : 0;
  if (textLen > 1500 || ratio > 0.1) {
    score += 7;
    checks.push(makeCheck('Server-side rendering', 'pass', 'Meaningful content ships in the initial HTML payload — no JS execution required to read it.'));
  } else {
    checks.push(makeCheck('Server-side rendering', 'fail', 'Almost no text in raw HTML — looks client-rendered. GPTBot, ClaudeBot and PerplexityBot do NOT execute JavaScript; to them this page is nearly blank. SSR or prerendering is the single biggest fix available.'));
  }

  const feed = $('link[type="application/rss+xml"], link[type="application/atom+xml"]').length;
  if (feed) score += 5;

  return { score: clamp(score), checks, title };
}

// ------------------------------------------------------------ grade logic

function letterGrade(s) {
  if (s >= 95) return 'A+';
  if (s >= 90) return 'A';
  if (s >= 85) return 'A-';
  if (s >= 80) return 'B+';
  if (s >= 74) return 'B';
  if (s >= 68) return 'B-';
  if (s >= 62) return 'C+';
  if (s >= 56) return 'C';
  if (s >= 50) return 'C-';
  if (s >= 40) return 'D';
  return 'F';
}

function verdict(s) {
  if (s >= 90) return 'Elite AI visibility. This page is engineered for the answer-engine era.';
  if (s >= 80) return 'Strong GEO foundation — a few optimizations from best-in-class.';
  if (s >= 68) return 'Solid but leaving citations on the table. The fixes below are high-leverage.';
  if (s >= 56) return 'Partially AI-visible. Answer engines can find you but rarely have a reason to cite you.';
  if (s >= 40) return 'Weak AI footprint. Most of this content is invisible or unquotable to LLM retrieval.';
  return 'Effectively invisible to AI search. Start with crawler access and server-rendered content.';
}

// ----------------------------------------------------------------- route

app.get('/api/analyze', async (req, res) => {
  try {
    const parsedUrl = normalizeUrl(req.query.url);
    const origin = parsedUrl.origin;

    // main page
    let main;
    try {
      main = await fetchWithTimeout(parsedUrl.href, 15000);
    } catch (e) {
      return res.status(502).json({ error: `Could not reach ${parsedUrl.hostname}: ${e.name === 'AbortError' ? 'request timed out' : e.message}` });
    }
    const html = await main.res.text();
    const $ = cheerio.load(html);
    $('script, style, noscript, svg, template').remove();
    const bodyText = $('body').text().replace(/\s+/g, ' ').trim();

    // ancillary fetches in parallel
    const probe = async (path) => {
      try {
        const { res: r } = await fetchWithTimeout(origin + path, 6000);
        return { status: r.status, text: r.ok ? await r.text() : '' };
      } catch {
        return { status: null, text: '' };
      }
    };
    const [robots, llms, sitemap] = await Promise.all([
      probe('/robots.txt'),
      probe('/llms.txt'),
      probe('/sitemap.xml'),
    ]);

    const $full = cheerio.load(html); // with scripts, for JSON-LD
    const metaRobots = $full('meta[name="robots"]').attr('content') || '';
    const xRobotsTag = main.res.headers.get('x-robots-tag') || '';

    const crawler = analyzeCrawlerAccess({
      robotsTxt: robots.status === 200 ? robots.text : '',
      robotsStatus: robots.status,
      metaRobots,
      xRobotsTag,
    });
    const structured = analyzeStructuredData($full, html);
    const content = analyzeContentStructure($);
    const answers = analyzeAnswerReadiness($, bodyText);
    const eeat = analyzeEEAT($full, html, structured.schemaTypes);
    const technical = analyzeTechnical({
      parsedUrl,
      mainStatus: main.res.status,
      elapsed: main.elapsed,
      $,
      html,
      llmsStatus: llms.status,
      sitemapStatus: sitemap.status,
      headers: main.res.headers,
    });

    const categories = [
      { key: 'crawler', name: 'AI Crawler Access', tagline: 'Can GPTBot, ClaudeBot & PerplexityBot even get in?', weight: 0.20, ...crawler },
      { key: 'structured', name: 'Structured Data & Schema', tagline: 'Entity extraction & knowledge-graph grounding', weight: 0.20, score: structured.score, checks: structured.checks },
      { key: 'answers', name: 'Answer-Readiness (AEO)', tagline: 'Snippet-ready, citable, prompt-aligned content', weight: 0.20, score: answers.score, checks: answers.checks },
      { key: 'content', name: 'Content Structure & Semantics', tagline: 'Passage-level chunking for RAG retrieval', weight: 0.15, ...content },
      { key: 'technical', name: 'Technical Machine-Readability', tagline: 'SSR, speed, llms.txt, metadata hygiene', weight: 0.15, score: technical.score, checks: technical.checks },
      { key: 'eeat', name: 'E-E-A-T & Trust Signals', tagline: 'Authorship, freshness, entity verifiability', weight: 0.10, ...eeat },
    ];

    const overall = clamp(categories.reduce((s, c) => s + c.score * c.weight, 0));

    // top recommendations = worst failing checks from heaviest categories
    const recs = [];
    for (const c of [...categories].sort((a, b) => a.score - b.score)) {
      for (const ch of c.checks) {
        if (ch.status === 'fail' && recs.length < 5) recs.push({ category: c.name, fix: ch.label, detail: ch.detail });
      }
    }
    for (const c of categories) {
      for (const ch of c.checks) {
        if (ch.status === 'warn' && recs.length < 5) recs.push({ category: c.name, fix: ch.label, detail: ch.detail });
      }
    }

    res.json({
      url: parsedUrl.href,
      finalUrl: main.res.url,
      title: technical.title || parsedUrl.hostname,
      scannedAt: new Date().toISOString(),
      responseMs: main.elapsed,
      words: answers.words,
      overall,
      grade: letterGrade(overall),
      verdict: verdict(overall),
      categories: categories.map(({ key, name, tagline, weight, score, checks }) => ({ key, name, tagline, weight, score, checks })),
      recommendations: recs,
    });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Scan failed' });
  }
});

app.listen(PORT, () => {
  console.log(`\n  AIvisible running →  http://localhost:${PORT}\n`);
});
