import { searchPublicWeb } from '@tulipfarm/agents/web-fetch';
import { publicWebUrlSchema } from '@tulipfarm/conversations/contracts';
import { z } from 'zod';
import { readOnboardingSite, siteLine, type OnboardingSite } from './onboarding-site.ts';
import { findWebsite, matchesName, type WebsiteHint } from './onboarding-website.ts';

export const businessLookupRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    website: z.string().trim().max(200).optional(),
    language: z
      .string()
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
      .max(35)
      .optional(),
    timeZone: z
      .string()
      .regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/)
      .max(64)
      .optional(),
  })
  .strict();

export const businessProfileSchema = z.strictObject({
  name: z.string().min(1).max(120),
  website: z.url({ protocol: /^https?$/ }).max(200),
  domain: z.string().min(1).max(120),
  summary: z.string().max(400),
  favicon: z
    .url({ protocol: /^https?$/ })
    .max(300)
    .optional(),
  source: z.enum(['website', 'search']),
});

export const businessLookupResponseSchema = z.strictObject({
  found: z.boolean(),
  business: businessProfileSchema.nullable(),
});

export const knowledgePreviewRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    website: z.string().trim().min(1).max(200),
    task: z.string().trim().max(600).optional(),
    language: z
      .string()
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
      .max(35)
      .optional(),
    timeZone: z
      .string()
      .regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/)
      .max(64)
      .optional(),
  })
  .strict();

export const knowledgeIndexedPageSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(300),
  title: z.string().min(1).max(120),
  path: z.string().min(1).max(80),
});

export const knowledgeFactSchema = z.strictObject({
  label: z.string().min(1).max(48),
  detail: z.string().min(1).max(220),
  sourceUrl: z
    .url({ protocol: /^https?$/ })
    .max(300)
    .optional(),
});

export const knowledgePreviewResponseSchema = z.strictObject({
  companyName: z.string().min(1).max(80),
  website: z.url({ protocol: /^https?$/ }).max(200),
  domain: z.string().min(1).max(120),
  favicon: z
    .url({ protocol: /^https?$/ })
    .max(300)
    .optional(),
  summary: z.string().min(1).max(280),
  pages: z.array(knowledgeIndexedPageSchema).min(1).max(4),
  facts: z.array(knowledgeFactSchema).min(1).max(5),
  deliverableTitle: z.string().min(1).max(120),
  deliverableBody: z.string().min(1).max(1800),
  nextQuestion: z.string().min(1).max(200),
  indexedContext: z.string().min(1).max(600),
});

export type BusinessLookupRequest = z.infer<typeof businessLookupRequestSchema>;
export type BusinessLookupResponse = z.infer<typeof businessLookupResponseSchema>;
export type KnowledgePreviewRequest = z.infer<typeof knowledgePreviewRequestSchema>;
export type KnowledgePreviewResponse = z.infer<typeof knowledgePreviewResponseSchema>;

export type CrawledKnowledgePage = {
  url: string;
  path: string;
  title: string;
  description: string;
  excerpt: string;
};

export type KnowledgeSynthesisInput = {
  companyName: string;
  website: string;
  domain: string;
  task: string;
  pages: CrawledKnowledgePage[];
  snippets: { url: string; title: string; description: string }[];
};

export type KnowledgeSynthesisOutput = {
  companyName?: string | undefined;
  summary: string;
  facts: { label: string; detail: string; sourceUrl?: string | undefined }[];
  deliverableTitle: string;
  deliverableBody: string;
  nextQuestion: string;
  indexedContext?: string | undefined;
};

const clean = (value: string, max: number) => value.replace(/\s+/g, ' ').trim().slice(0, max);

const promoOrChrome =
  /cookie|javascript|skip to|sign in|log in|sign up|privacy|accept|subscribe|free credits|get started|book a demo|preview\s*get/i;
const legalNoise = /\b(the|inc|llc|ltd|limited|pvt|private|co|company|corp|corporation|gmbh|plc|llp)\b/gi;
const nonHtmlAsset = /\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|xml|json|css|js|mp4|woff2?)$/i;

const compact = (value: string) =>
  value
    .toLowerCase()
    .replace(legalNoise, '')
    .replace(/[^a-z0-9]/g, '');

function looksLikeWebsiteInput(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(trimmed);
}

function humanizeDomain(domain: string) {
  const label = hostLabel(domain);
  if (!label) return domain;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function normalizeWebsiteInput(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = publicWebUrlSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const url = new URL(parsed.data);
  if (!url.hostname.includes('.')) return null;
  return url.href;
}

function domainOf(website: string) {
  return new URL(website).hostname.replace(/^www\./i, '');
}

function pathOf(url: string) {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return pathname || '/';
  } catch {
    return '/';
  }
}

function hostLabel(host: string) {
  const parts = host
    .toLowerCase()
    .replace(/^www\./, '')
    .split('.');
  const suffix = parts.length > 2 && parts.at(-2)!.length <= 3 ? 2 : 1;
  return (parts.at(-(suffix + 1)) ?? parts[0]!).replace(/[^a-z0-9]/g, '');
}

function titleHead(rawTitle: string | undefined) {
  const title = clean(rawTitle ?? '', 120);
  if (!title) return null;
  const head = title.split(/\s*(?:\||—|–|:\s|\s-\s)\s*/)[0]?.trim();
  return head && head.length >= 2 && head.length <= 50 ? head : null;
}

function pickBusinessName(siteTitle: string | undefined, snippetTitle: string | undefined, fallbackName: string) {
  const key = compact(fallbackName);
  const candidates = [titleHead(snippetTitle), titleHead(siteTitle)].filter((v): v is string => Boolean(v));
  const matching = candidates.find(candidate => {
    const ck = compact(candidate);
    return ck.length >= 2 && key.length >= 2 && (ck === key || ck.includes(key) || key.includes(ck));
  });
  if (matching) return matching;
  const shortCandidate = candidates.find(candidate => candidate.split(/\s+/).length <= 4);
  return shortCandidate ?? fallbackName;
}

function pickBusinessSummary(
  site: OnboardingSite | null,
  snippet: { title: string; description: string } | null,
  chosenName: string,
) {
  if (site && site.description.length >= 30 && !promoOrChrome.test(site.description)) {
    return clean(site.description, 240);
  }
  const snippetDesc = clean(snippet?.description ?? '', 240);
  if (snippetDesc.length >= 35 && !promoOrChrome.test(snippetDesc)) {
    return snippetDesc;
  }
  if (site) {
    const line = site.text
      .split('\n')
      .find(text => text.length >= 45 && text.length <= 240 && text.includes(' ') && !promoOrChrome.test(text));
    if (line) return clean(line, 240);
  }
  const fallback = siteLine(site);
  if (fallback && !promoOrChrome.test(fallback)) return fallback;
  const rawTitle = clean(site?.title ?? '', 200);
  if (rawTitle.length >= 20 && rawTitle.toLowerCase() !== chosenName.toLowerCase()) return rawTitle;
  return snippetDesc;
}

function isConfidentSearchMatch(
  host: string,
  name: string,
  site: OnboardingSite | null,
  snippet: { title: string; description: string } | null,
) {
  const key = compact(name);
  const siteKey = hostLabel(host);
  if (!key || !siteKey) return false;
  if (siteKey === key) return true;
  if (key.length >= 4 && siteKey.includes(key)) return true;
  if (siteKey.length >= 4 && key.includes(siteKey) && siteKey.length / key.length >= 0.55) return true;
  const needle = name.toLowerCase().trim();
  const titles = [site?.title ?? '', snippet?.title ?? ''].map(t => t.toLowerCase());
  return titles.some(title => title.includes(needle));
}

async function searchSnippet(query: string, hint: WebsiteHint, signal: AbortSignal, expectedHost?: string) {
  const result = await searchPublicWeb({ query, window: 'any', limit: 6, language: hint.language, signal }).catch(
    () => null,
  );
  if (!result?.sources.length) return null;
  if (expectedHost) {
    const host = expectedHost.replace(/^www\./i, '').toLowerCase();
    const matched = result.sources.find(source => domainOf(source.url).toLowerCase() === host);
    if (matched) return matched;
  }
  return result.sources[0] ?? null;
}

export async function lookupOnboardingBusiness(
  input: BusinessLookupRequest,
  signal: AbortSignal,
  deps: {
    readSite: typeof readOnboardingSite;
    findWebsite: typeof findWebsite;
  } = { readSite: readOnboardingSite, findWebsite },
): Promise<BusinessLookupResponse> {
  const hint: WebsiteHint = { language: input.language, timeZone: input.timeZone };
  const nameLooksLikeSite = !input.website?.trim() && looksLikeWebsiteInput(input.name);
  const explicitUrl = normalizeWebsiteInput(input.website?.trim() || (nameLooksLikeSite ? input.name : undefined));
  const rawName = clean(input.name, 80);
  const name = nameLooksLikeSite && explicitUrl ? humanizeDomain(domainOf(explicitUrl)) : rawName;

  if (explicitUrl) {
    const domain = domainOf(explicitUrl);
    const [site, snippet] = await Promise.all([
      deps.readSite(explicitUrl, signal),
      searchSnippet(`${name} site:${domain}`, hint, signal, domain),
    ]);
    if (!site && !snippet) return { found: false, business: null };
    const businessName = pickBusinessName(site?.title, snippet?.title, name);
    return {
      found: true,
      business: {
        name: businessName,
        website: explicitUrl,
        domain,
        summary: pickBusinessSummary(site, snippet, businessName),
        ...(site?.favicon ? { favicon: site.favicon } : {}),
        source: 'website',
      },
    };
  }

  if (name.length < 2) return { found: false, business: null };
  const foundUrl = await deps.findWebsite(name, hint, signal);
  if (foundUrl) {
    const domain = domainOf(foundUrl);
    const [site, snippet]: [OnboardingSite | null, { url: string; title: string; description: string } | null] =
      await Promise.all([deps.readSite(foundUrl, signal), searchSnippet(`${name} ${domain}`, hint, signal, domain)]);
    if (isConfidentSearchMatch(domain, name, site, snippet)) {
      const businessName = pickBusinessName(site?.title, snippet?.title, name);
      return {
        found: true,
        business: {
          name: businessName,
          website: foundUrl,
          domain,
          summary: pickBusinessSummary(site, snippet, businessName),
          ...(site?.favicon ? { favicon: site.favicon } : {}),
          source: 'search',
        },
      };
    }
  }

  const city = hint.timeZone?.includes('/') ? hint.timeZone.split('/').at(-1)!.replaceAll('_', ' ') : null;
  const query = city ? `${name} ${city}` : `${name} official website`;
  const searchResult = await searchPublicWeb({
    query,
    window: 'any',
    limit: 6,
    language: hint.language,
    signal,
  }).catch(() => null);
  const normalizedName = name.toLowerCase();
  const best = searchResult?.sources.find(source => {
    const host = new URL(source.url).hostname;
    if (matchesName(host, name) && isConfidentSearchMatch(host, name, null, source)) return true;
    const title = source.title.toLowerCase();
    return title.startsWith(normalizedName) && source.description.trim().length >= 30;
  });
  if (!best) return { found: false, business: null };
  const domain = domainOf(best.url);
  const site = await deps.readSite(best.url, signal);
  const businessName = pickBusinessName(site?.title, best.title, name);
  return {
    found: true,
    business: {
      name: businessName,
      website: best.url,
      domain,
      summary: pickBusinessSummary(site, best, businessName),
      ...(site?.favicon ? { favicon: site.favicon } : {}),
      source: 'search',
    },
  };
}

function scoreSubpage(url: string) {
  const path = pathOf(url).toLowerCase();
  if (path === '/') return -1;
  if (/^\/(terms|privacy|legal|cookie|cookies|policy|disclaimer|gdpr|security-policy)(\/|$)/.test(path)) {
    return -1;
  }
  if (/^\/(docs|documentation|about|product|features|solutions|pricing|how-it-works|platform)(\/|$)/.test(path)) {
    return 3;
  }
  if (/^\/(blog|guides|faq|help|customers|use-cases|contact)(\/|$)/.test(path)) return 2;
  return 1;
}

function fallbackKnowledgeSynthesis(input: KnowledgeSynthesisInput): KnowledgePreviewResponse {
  const primary = input.pages[0];
  const summary = clean(
    primary?.description ||
      input.snippets[0]?.description ||
      primary?.excerpt.split('\n').find(line => line.length >= 40 && !promoOrChrome.test(line)) ||
      `${input.companyName} (${input.domain}).`,
    260,
  );
  const facts: { label: string; detail: string; sourceUrl?: string }[] = [];
  for (const page of input.pages) {
    const detail = clean(
      page.description ||
        page.excerpt.split('\n').find(line => line.length >= 40 && !promoOrChrome.test(line)) ||
        page.title,
      200,
    );
    if (!detail) continue;
    const label =
      page.path === '/' ? 'Overview' : clean(page.title.split(/\s*(?:\||—|–|:\s|\s-\s)\s*/)[0] || page.path, 44);
    facts.push({ label, detail, sourceUrl: page.url });
    if (facts.length >= 4) break;
  }
  if (facts.length === 0) {
    facts.push({ label: 'Website', detail: summary, sourceUrl: input.website });
  }
  const deliverableTitle = `Tailored brief for ${input.companyName}`;
  const deliverableBody = [
    `Based on what I read on **${input.domain}**, here’s what I already know about **${input.companyName}**:`,
    '',
    ...facts.map(fact => `- **${fact.label}:** ${fact.detail}`),
    '',
    `Once you connect your tools, your assistant will use these details automatically when helping with **${clean(input.task || 'your daily work', 120)}**.`,
  ].join('\n');
  const indexedContext = clean(
    `${input.companyName} (${input.domain}): ${summary} Pages read: ${input.pages.map(p => `${p.title} (${p.path})`).join('; ')}.`,
    580,
  );
  return {
    companyName: clean(input.companyName, 80),
    website: input.website,
    domain: input.domain,
    summary,
    pages: input.pages.slice(0, 4).map(page => ({
      url: page.url,
      title: clean(page.title || input.companyName, 110),
      path: clean(page.path, 80),
    })),
    facts,
    deliverableTitle: clean(deliverableTitle, 120),
    deliverableBody: deliverableBody.slice(0, 1780),
    nextQuestion: `Ask me to draft an email, prep a meeting, or answer a question about ${input.companyName}.`,
    indexedContext,
  };
}

export async function crawlBusinessKnowledge(
  input: KnowledgePreviewRequest,
  signal: AbortSignal,
  deps: {
    readSite: typeof readOnboardingSite;
    synthesize?: (crawl: KnowledgeSynthesisInput, signal: AbortSignal) => Promise<KnowledgeSynthesisOutput | null>;
  } = { readSite: readOnboardingSite },
): Promise<KnowledgePreviewResponse> {
  const normalizedUrl = normalizeWebsiteInput(input.website);
  if (!normalizedUrl) {
    throw new Error('invalid-website');
  }
  const domain = domainOf(normalizedUrl);
  const rawName = clean(input.name, 80);
  const baseName = looksLikeWebsiteInput(rawName) ? humanizeDomain(domain) : rawName;
  const hint: WebsiteHint = { language: input.language, timeZone: input.timeZone };

  const [homeSite, domainSearch, brandSearch] = await Promise.all([
    deps.readSite(normalizedUrl, signal),
    searchPublicWeb({ query: `site:${domain}`, window: 'any', limit: 8, language: hint.language, signal }).catch(
      () => null,
    ),
    searchPublicWeb({
      query: `"${baseName}" ${domain}`,
      window: 'any',
      limit: 5,
      language: hint.language,
      signal,
    }).catch(() => null),
  ]);

  const seenUrls = new Set<string>([normalizedUrl.replace(/\/+$/, '')]);
  const snippets: { url: string; title: string; description: string }[] = [];
  const candidateSubpages: { url: string; title: string; description: string; score: number }[] = [];

  for (const source of [...(domainSearch?.sources ?? []), ...(brandSearch?.sources ?? [])]) {
    const cleanUrl = source.url.split('#')[0]!.replace(/\/+$/, '');
    if (snippets.every(existing => existing.url !== source.url)) {
      snippets.push(source);
    }
    try {
      const parsed = new URL(cleanUrl);
      if (domainOf(cleanUrl).toLowerCase() !== domain.toLowerCase()) continue;
      if (nonHtmlAsset.test(parsed.pathname)) continue;
      if (seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);
      candidateSubpages.push({
        url: cleanUrl,
        title: source.title,
        description: source.description,
        score: scoreSubpage(cleanUrl),
      });
    } catch {}
  }

  candidateSubpages.sort((a, b) => b.score - a.score);
  const subpagesToCrawl = candidateSubpages.filter(candidate => candidate.score > 0).slice(0, 3);
  const subpageReads = await Promise.all(
    subpagesToCrawl.map(async candidate => ({
      candidate,
      site: await deps.readSite(candidate.url, signal),
    })),
  );

  const homeSnippet = snippets.find(s => domainOf(s.url).toLowerCase() === domain.toLowerCase()) ?? snippets[0] ?? null;
  const companyName = pickBusinessName(homeSite?.title, homeSnippet?.title, baseName);

  const pages: CrawledKnowledgePage[] = [
    {
      url: normalizedUrl,
      path: pathOf(normalizedUrl),
      title: clean(homeSite?.title || homeSnippet?.title || companyName, 120),
      description: pickBusinessSummary(homeSite, homeSnippet, companyName),
      excerpt: clean(homeSite?.text ?? homeSnippet?.description ?? '', 2200),
    },
  ];

  for (const { candidate, site } of subpageReads) {
    const excerpt = clean(site?.text ?? candidate.description, 1800);
    if (!site && !candidate.description) continue;
    pages.push({
      url: candidate.url,
      path: pathOf(candidate.url),
      title: clean(site?.title || candidate.title || pathOf(candidate.url), 120),
      description: clean(site?.description || candidate.description, 260),
      excerpt,
    });
  }

  const synthesisInput: KnowledgeSynthesisInput = {
    companyName,
    website: normalizedUrl,
    domain,
    task: clean(input.task ?? '', 500),
    pages,
    snippets: snippets.slice(0, 6),
  };

  const favicon = homeSite?.favicon ?? subpageReads.find(entry => entry.site?.favicon)?.site?.favicon;
  const baseFallback = fallbackKnowledgeSynthesis(synthesisInput);
  const fallback: KnowledgePreviewResponse = {
    ...baseFallback,
    ...(favicon ? { favicon } : {}),
  };
  if (!deps.synthesize) return fallback;

  try {
    const synthesized = await deps.synthesize(synthesisInput, signal);
    if (!synthesized) return fallback;
    const validPageUrls = new Set(pages.map(p => p.url));
    const facts = synthesized.facts
      .map(fact => ({
        label: clean(fact.label, 48),
        detail: clean(fact.detail, 220),
        ...(fact.sourceUrl && validPageUrls.has(fact.sourceUrl) ? { sourceUrl: fact.sourceUrl } : {}),
      }))
      .filter(fact => fact.label.length > 0 && fact.detail.length > 0)
      .slice(0, 5);
    const resolvedName = clean(synthesized.companyName || companyName, 80);
    const resolvedSummary = clean(synthesized.summary || fallback.summary, 280);
    const indexedContext = clean(
      synthesized.indexedContext ||
        `${resolvedName} (${domain}): ${resolvedSummary} Facts: ${facts.map(f => `${f.label}: ${f.detail}`).join(' | ')}`,
      580,
    );
    return {
      companyName: resolvedName,
      website: normalizedUrl,
      domain,
      ...(favicon ? { favicon } : {}),
      summary: resolvedSummary,
      pages: fallback.pages,
      facts: facts.length > 0 ? facts : fallback.facts,
      deliverableTitle: clean(synthesized.deliverableTitle || fallback.deliverableTitle, 120),
      deliverableBody: synthesized.deliverableBody.trim().slice(0, 1780) || fallback.deliverableBody,
      nextQuestion: clean(synthesized.nextQuestion || fallback.nextQuestion, 200),
      indexedContext,
    };
  } catch {
    return fallback;
  }
}
