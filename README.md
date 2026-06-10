# AIvisible 👁️ — Free AI Search Optimization (GEO/AEO) Grader

Enter any URL → get a 1–100 AI visibility score across six weighted categories, 30+ live checks, and a final letter grade. No signup, nothing stored.

## Run it

Requires Node.js 18+ (https://nodejs.org).

```
npm install
npm start
```

Open http://localhost:3000

## What it scores

| Category | Weight | Checks |
|---|---|---|
| AI Crawler Access | 20% | robots.txt parsed against 14 AI user-agents (GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, Google-Extended, Applebot-Extended, CCBot…), noindex/noai directives |
| Structured Data & Schema | 20% | JSON-LD presence + validity, FAQPage/Article/Organization/HowTo/BreadcrumbList/WebSite/Person, Open Graph |
| Answer-Readiness (AEO) | 20% | Content depth, question-form headings, snippet-ready lead, FAQ content, citable data points, TL;DR blocks |
| Content Structure & Semantics | 15% | H1 hygiene, H2–H4 chunking, semantic HTML5, lists/tables, paragraph length (RAG-friendly passages) |
| Technical Machine-Readability | 15% | HTTPS, response time, title/description/canonical/lang, llms.txt, sitemap.xml, alt text, server-side rendering detection |
| E-E-A-T & Trust | 10% | Author attribution, datePublished/dateModified, about/contact links, outbound citations, entity schema |

Final score = weighted average → letter grade (A+ … F).

## Deploy free

Works on any Node host: Render, Railway, Fly.io free tiers. Set start command to `npm start`; the app respects `PORT`.

## Notes

- The scanner reads raw HTML only — exactly like real AI crawlers, which do not execute JavaScript. A low "crawlable words" count on a JS-heavy site is the point, not a bug.
- Scores are heuristic guidance, not a guarantee of AI citations.
