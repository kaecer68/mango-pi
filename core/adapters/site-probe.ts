import { createHash } from "node:crypto";

export interface SiteProbeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  redirect?: "follow" | "manual" | "error";
  signal?: AbortSignal;
}

export interface SiteProbeFetchResponse {
  status: number;
  ok?: boolean;
  url?: string;
  headers?: Record<string, string> | { get?: (name: string) => string | null | undefined };
  text?: string | (() => Promise<string>);
  body?: string;
}

export type SiteProbeFetcher = (
  url: string,
  init?: SiteProbeFetchInit,
) => Promise<SiteProbeFetchResponse>;

export interface SiteProbeOptions {
  fetcher?: SiteProbeFetcher;
  fetchImpl?: SiteProbeFetcher;
  timeoutMs?: number;
  maxLinks?: number;
  maxHeadings?: number;
  signal?: AbortSignal;
  userAgent?: string;
}

export interface SiteProbeLink {
  url: string;
  href?: string;
  text: string;
  internal: boolean;
  hash?: string;
}

export interface SiteProbeResult {
  ok: boolean;
  url: string;
  final_url: string;
  status: number;
  title: string;
  description?: string;
  lang?: string;
  headings: string[];
  links: SiteProbeLink[];
  link_urls?: string[];
  internal_links: string[];
  external_links: string[];
  link_count: number;
  content_sha256?: string;
  probed_at: string;
  error?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
};

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function normalizeText(value: string, maxLength = 200): string {
  const text = decodeEntities(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function stripNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
}

function extractMeta(html: string, name: string): string | undefined {
  const pattern = new RegExp(
    `<meta\\b[^>]*?(?:name|property)\\s*=\\s*["']${name}["'][^>]*>`,
    "i",
  );
  const tag = html.match(pattern)?.[0];
  if (!tag) return undefined;
  const content = tag.match(/content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const raw = content?.[1] ?? content?.[2] ?? content?.[3];
  if (!raw) return undefined;
  const text = normalizeText(raw, 300);
  return text || undefined;
}

function resolveLink(href: string, baseUrl: string): URL | null {
  const trimmed = decodeEntities(href).trim();
  if (!trimmed) return null;
  if (/^(javascript|mailto|tel|data):/i.test(trimmed)) return null;
  if (trimmed.startsWith("#")) return null;
  try {
    const url = new URL(trimmed, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function parseHtml(html: string, baseUrl: string, options: { maxLinks: number; maxHeadings: number }) {
  const cleaned = stripNonContent(html);
  const titleMatch = cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? normalizeText(titleMatch[1] ?? "", 200) : "";
  const description = extractMeta(cleaned, "description");
  const langMatch = cleaned.match(/<html\b[^>]*\blang\s*=\s*["']([^"']+)["']/i);
  const lang = langMatch?.[1]?.trim();

  const headings: string[] = [];
  const headingRe = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let headingMatch: RegExpExecArray | null;
  while ((headingMatch = headingRe.exec(cleaned)) !== null) {
    const text = normalizeText(headingMatch[2] ?? "", 180);
    if (text && !headings.includes(text)) headings.push(text);
    if (headings.length >= options.maxHeadings) break;
  }

  const base = (() => {
    try {
      return new URL(baseUrl);
    } catch {
      return null;
    }
  })();
  const links: SiteProbeLink[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b([^>]*?)>([\s\S]*?)<\/a>/gi;
  let anchorMatch: RegExpExecArray | null;
  while ((anchorMatch = anchorRe.exec(cleaned)) !== null) {
    const attrs = anchorMatch[1] ?? "";
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    if (!rawHref) continue;
    const resolved = resolveLink(rawHref, baseUrl);
    if (!resolved) continue;
    const href = resolved.toString();
    if (seen.has(href)) continue;
    seen.add(href);
    const text = normalizeText(anchorMatch[2] ?? "", 120);
    const internal = Boolean(base && resolved.origin === base.origin);
    links.push({
      url: href,
      href,
      text,
      internal,
      hash: createHash("sha256").update(href).digest("hex").slice(0, 12),
    });
    if (links.length >= options.maxLinks) break;
  }
  return { title, description, lang, headings, links };
}

async function readText(response: SiteProbeFetchResponse): Promise<string> {
  if (typeof response.text === "string") return response.text;
  if (typeof response.text === "function") return await response.text();
  if (typeof response.body === "string") return response.body;
  return "";
}

function combineSignals(timeoutMs: number, external?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    },
  };
}

function emptyResult(url: string, error: string, status = 0): SiteProbeResult {
  return {
    ok: false,
    url,
    final_url: url,
    status,
    title: "",
    headings: [],
    links: [],
    internal_links: [],
    external_links: [],
    link_count: 0,
    probed_at: nowIso(),
    error,
  };
}

export async function probeSite(
  urlOrOptions: string | (SiteProbeOptions & { url?: string }) | SiteProbeFetcher,
  optionsOrFetcher: SiteProbeOptions | SiteProbeFetcher = {},
): Promise<SiteProbeResult> {
  let rawUrl: string;
  let options: SiteProbeOptions;
  if (typeof urlOrOptions === "function") {
    rawUrl = "";
    options = { fetcher: urlOrOptions };
  } else if (urlOrOptions && typeof urlOrOptions === "object") {
    const fused = urlOrOptions as SiteProbeOptions & { url?: string };
    rawUrl = String(fused.url ?? "").trim();
    options = { ...fused, ...(typeof optionsOrFetcher === "function" ? { fetcher: optionsOrFetcher } : (optionsOrFetcher as SiteProbeOptions)) };
  } else {
    rawUrl = String(urlOrOptions ?? "").trim();
    options = typeof optionsOrFetcher === "function" ? { fetcher: optionsOrFetcher } : optionsOrFetcher;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return emptyResult(rawUrl, "只支援 http/https URL");
    }
  } catch {
    return emptyResult(rawUrl, "URL 格式不合法");
  }

  const timeoutMs = options.timeoutMs ?? 5000;
  const maxLinks = Math.max(0, options.maxLinks ?? 50);
  const maxHeadings = Math.max(0, options.maxHeadings ?? 20);
  const fetchFn: SiteProbeFetcher =
    options.fetcher ??
    options.fetchImpl ??
    ((target, init) =>
      fetch(target, {
        method: init?.method ?? "GET",
        headers: init?.headers,
        redirect: init?.redirect ?? "follow",
        signal: init?.signal,
      }) as unknown as Promise<SiteProbeFetchResponse>);

  const { signal, cleanup } = combineSignals(timeoutMs, options.signal);
  try {
    const response = await fetchFn(parsedUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal,
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": options.userAgent ?? "MANGO-PI site-probe/1.0",
      },
    });
    const status =
      response.status === undefined
        ? response.ok === false
          ? 0
          : 200
        : Number(response.status);
    const finalUrl = typeof response.url === "string" && response.url ? response.url : parsedUrl.toString();
    if (status < 200 || status >= 300) {
      return emptyResult(parsedUrl.toString(), `HTTP ${status}`, status);
    }
    const html = await readText(response);
    const parsed = parseHtml(html, finalUrl, { maxLinks, maxHeadings });
    const internal_links = parsed.links.filter((link) => link.internal).map((link) => link.url);
    const external_links = parsed.links.filter((link) => !link.internal).map((link) => link.url);
    return {
      ok: true,
      url: parsedUrl.toString(),
      final_url: finalUrl,
      status,
      title: parsed.title,
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.lang ? { lang: parsed.lang } : {}),
      headings: parsed.headings,
      links: parsed.links,
      link_urls: parsed.links.map((link) => link.url),
      internal_links,
      external_links,
      link_count: parsed.links.length,
      content_sha256: createHash("sha256").update(html).digest("hex"),
      probed_at: nowIso(),
    };
  } catch (caught) {
    const err = caught as { name?: string; message?: string };
    const error =
      err?.name === "AbortError"
        ? `請求逾時（${timeoutMs}ms）或已中止`
        : err?.message ?? String(caught);
    return emptyResult(parsedUrl.toString(), error);
  } finally {
    cleanup();
  }
}

export const runSiteProbe = probeSite;
export const probeUrl = probeSite;
export default probeSite;
