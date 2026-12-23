import type { BrandConfig, GateRules } from "../tenant/workspace";

export type GateSeverity = "INFO" | "WARN" | "BLOCK";
export type GateVerdict = "PASS" | "WARN" | "BLOCK";

export interface GateDocument {
  path?: string;
  content: string;
  channel?: string;
  /** 故事母本／非社群派生載體：不套用 social_post 的 channel_max_length / hashtag_limit */
  skipChannelLength?: boolean;
  carrierKind?: string;
}

export interface GateCheck {
  id: string;
  category: string;
  severity: GateSeverity;
  message: string;
  evidence?: string;
  path?: string;
  channel?: string;
}

export interface GateResult {
  verdict: GateVerdict;
  checks: GateCheck[];
  blockingCount: number;
  warnCount: number;
}

export interface FetcherResult {
  status: number;
}

export type Fetcher = (url: string) => Promise<FetcherResult> | FetcherResult;

export interface DeterministicGateOptions {
  rules: GateRules;
  brand: BrandConfig;
  documents: GateDocument[];
  channel?: string;
  fetcher?: Fetcher;
  timeoutMs?: number;
}

function isAsciiTokenChar(ch: string | undefined): boolean {
  return ch !== undefined && /^[A-Za-z0-9._:/?&=+#%~-]$/.test(ch);
}

function snippet(text: string, index: number, length: number, pad = 20): string {
  let start = Math.max(0, index - pad);
  let end = Math.min(text.length, index + length + pad);
  let prefix = "";
  let suffix = "";

  // 避免從 URL 或英文 token 中間截斷：優先往前對齊完整 token，超長則往後推至下一個空白並加省略號。
  if (start > 0 && isAsciiTokenChar(text[start]) && isAsciiTokenChar(text[start - 1])) {
    let rewind = start;
    const minRewind = Math.max(0, start - 60);
    while (rewind > minRewind && isAsciiTokenChar(text[rewind - 1])) {
      rewind -= 1;
    }
    if (rewind === 0 || !isAsciiTokenChar(text[rewind - 1])) {
      start = rewind;
    } else {
      let forward = start;
      while (forward < index && isAsciiTokenChar(text[forward])) {
        forward += 1;
      }
      start = forward;
      prefix = "…";
    }
  }

  if (end < text.length && isAsciiTokenChar(text[end - 1]) && isAsciiTokenChar(text[end])) {
    let extend = end;
    const maxExtend = Math.min(text.length, end + 30);
    while (extend < maxExtend && isAsciiTokenChar(text[extend])) {
      extend += 1;
    }
    if (extend === text.length || !isAsciiTokenChar(text[extend])) {
      end = extend;
    } else {
      suffix = "…";
    }
  }

  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

function findAllLiteral(text: string, term: string): Array<{ index: number; length: number }> {
  const out: Array<{ index: number; length: number }> = [];
  if (!term) return out;
  const lowerText = text.toLowerCase();
  const lowerTerm = term.toLowerCase();
  let from = 0;
  while (from <= lowerText.length) {
    const idx = lowerText.indexOf(lowerTerm, from);
    if (idx === -1) break;
    out.push({ index: idx, length: term.length });
    from = idx + Math.max(1, term.length);
  }
  return out;
}

function findAllRegex(text: string, pattern: string): Array<{ index: number; length: number; match: string }> {
  const out: Array<{ index: number; length: number; match: string }> = [];
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "gi");
  } catch {
    return out;
  }
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    out.push({ index: match.index, length: match[0].length, match: match[0] });
    if (!regex.global) break;
  }
  return out;
}

function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    let href = url.toString();
    if (href.endsWith("/")) href = href.slice(0, -1);
    return href;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function extractUrls(content: string): string[] {
  const urls = new Set<string>();
  const regex = /https?:\/\/[^\s<>"'）)\]】]+/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    let url = match[0].replace(/[.,;:!?。，；：！？]+$/g, "");
    try {
      url = new URL(url).toString();
    } catch {
      // keep raw
    }
    urls.add(url);
  }
  return [...urls];
}

function isDnsError(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string }; message?: string } | undefined;
  const code = e?.code ?? e?.cause?.code ?? "";
  const msg = e?.message ?? "";
  return (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ERR_NAME_NOT_RESOLVED" ||
    /ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|getaddrinfo/i.test(msg)
  );
}

function isTimeoutError(error: unknown): boolean {
  const e = error as { name?: string; code?: string; message?: string } | undefined;
  const name = e?.name ?? "";
  const code = e?.code ?? "";
  const msg = e?.message ?? "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    /timeout|timed out|aborted/i.test(msg)
  );
}

async function defaultFetcher(url: string, timeoutMs: number): Promise<FetcherResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
    });
    return { status: response.status };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDeterministicGate(options: DeterministicGateOptions): Promise<GateResult> {
  const { rules, brand } = options;
  const checks: GateCheck[] = [];
  const add = (check: GateCheck): void => {
    checks.push(check);
  };
  const negationEnabled = rules.negation_exemption?.enabled !== false;
  const windowSize = rules.negation_exemption?.window ?? 15;
  const negationWords = rules.negation_exemption?.words ?? ["不", "沒", "非", "無", "不會", "沒有", "禁止", "避免"];
  const negationRegex = new RegExp(
    negationWords.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  );
  const zeroToleranceTerms = [
    ...(rules.zero_tolerance_terms ?? []),
    ...(brand.entity_rules?.zero_tolerance_terms ?? []),
  ];
  const fetchFn: Fetcher =
    options.fetcher ?? ((url: string) => defaultFetcher(url, options.timeoutMs ?? 5000));
  const plannedUrls = new Set((brand.planned_urls ?? []).map((url) => normalizeUrl(url)));

  for (const doc of options.documents) {
    const pathLabel = doc.path;
    const channel = doc.channel ?? options.channel;
    const content = doc.content;
    const carrierKind = doc.carrierKind;
    const skipChannelLength =
      doc.skipChannelLength === true ||
      carrierKind === "story_master" ||
      carrierKind === "comic_4panel" ||
      carrierKind === "poster_copy" ||
      carrierKind === "short_video_script";

    // 1) 零容忍詞（停用舊名）：無否定豁免
    for (const term of zeroToleranceTerms) {
      for (const hit of findAllLiteral(content, term)) {
        add({
          id: "zero_tolerance_term",
          category: "brand_entity",
          severity: "BLOCK",
          path: pathLabel,
          channel,
          message: `零容忍停用詞「${term}」命中（不允許否定詞豁免）`,
          evidence: snippet(content, hit.index, hit.length, windowSize),
        });
      }
    }

    // 2) 禁用詞（含否定詞豁免）
    for (const term of rules.banned_words ?? []) {
      for (const hit of findAllLiteral(content, term)) {
        const start = Math.max(0, hit.index - windowSize);
        const end = Math.min(content.length, hit.index + hit.length + windowSize);
        const windowText = content.slice(start, end);
        const negated = negationEnabled && negationRegex.test(windowText);
        if (negated) {
          add({
            id: "banned_word_negation_exempt",
            category: "banned_word",
            severity: "INFO",
            path: pathLabel,
            channel,
            message: `禁用詞「${term}」命中，但前後 ${windowSize} 字內有否定詞，依規則豁免`,
            evidence: windowText.replace(/\s+/g, " ").trim(),
          });
        } else {
          add({
            id: "banned_word",
            category: "banned_word",
            severity: "BLOCK",
            path: pathLabel,
            channel,
            message: `命中禁用詞「${term}」且無否定詞豁免`,
            evidence: snippet(content, hit.index, hit.length, windowSize),
          });
        }
      }
    }

    // 3) 額外阻擋 regex
    for (const pattern of rules.additional_blocked_patterns ?? []) {
      for (const hit of findAllRegex(content, pattern)) {
        add({
          id: "additional_blocked_pattern",
          category: "banned_pattern",
          severity: "BLOCK",
          path: pathLabel,
          channel,
          message: `命中額外阻擋規則：${pattern}`,
          evidence: snippet(content, hit.index, hit.length, windowSize),
        });
      }
    }

    // 4) 未定案宣稱 regex
    for (const claim of rules.undecided_claims ?? []) {
      if (!claim.pattern) continue;
      for (const hit of findAllRegex(content, claim.pattern)) {
        add({
          id: "undecided_claim",
          category: "undecided_claim",
          severity: "BLOCK",
          path: pathLabel,
          channel,
          message: `命中未定案／無證據宣稱規則：${claim.pattern}`,
          evidence: snippet(content, hit.index, hit.length, windowSize),
        });
      }
    }

    // 4.5) L3 語氣軟提醒（永不 BLOCK）
    for (const term of rules.soft_style_terms ?? []) {
      for (const hit of findAllLiteral(content, term)) {
        add({
          id: "soft_style_term",
          category: "soft_style",
          severity: "WARN",
          path: pathLabel,
          channel,
          message: `L3 語氣軟提醒「${term}」命中（僅 WARN，不擋稿）`,
          evidence: snippet(content, hit.index, hit.length, windowSize),
        });
      }
    }

    // 5) 語氣掃描
    const riskAppetite = brand.risk_appetite;
    for (const [toneName, toneRule] of Object.entries(rules.tone ?? {})) {
      const patterns = toneRule.patterns ?? (toneRule.pattern ? [toneRule.pattern] : []);
      let severity: GateSeverity = toneRule.severity ?? "BLOCK";
      if (
        (riskAppetite === "bold" || riskAppetite === "wild") &&
        toneRule.hard_law !== true &&
        severity === "BLOCK"
      ) {
        severity = "WARN";
      }
      for (const pattern of patterns) {
        for (const hit of findAllRegex(content, pattern)) {
          add({
            id: `tone_${toneName}`,
            category: "tone",
            severity,
            path: pathLabel,
            channel,
            message: `語氣規則「${toneName}」命中：${hit.match}`,
            evidence: snippet(content, hit.index, hit.length, windowSize),
          });
        }
      }
    }

    // 6) 渠道與格式
    if (channel) {
      if ((rules.blocked_channels ?? []).includes(channel)) {
        add({
          id: "blocked_channel",
          category: "channel",
          severity: "BLOCK",
          path: pathLabel,
          channel,
          message: `渠道「${channel}」被 gate-rules 標記為本季禁發`,
        });
      } else if (!skipChannelLength) {
        const limit = rules.channel_limits?.[channel];
        const length = Array.from(content).length;
        if (limit?.max !== undefined && length > limit.max) {
          add({
            id: "channel_max_length",
            category: "channel",
            severity: "BLOCK",
            path: pathLabel,
            channel,
            message: `渠道「${channel}」字數 ${length} 超過上限 ${limit.max}`,
          });
        }
        if (limit?.max !== undefined && length <= limit.max) {
          add({
            id: "channel_length_ok",
            category: "channel",
            severity: "INFO",
            path: pathLabel,
            channel,
            message: `渠道「${channel}」字數 ${length} 在 ≤${limit.max} 範圍內`,
          });
        }
      }
      const hashtagLimit = rules.hashtag_limit;
      if (hashtagLimit !== undefined && !skipChannelLength) {
        const hashtags = content.match(/(?:^|\s)#[\p{L}\p{N}_]+/gu) ?? [];
        if (hashtags.length > hashtagLimit) {
          add({
            id: "hashtag_limit",
            category: "channel",
            severity: "BLOCK",
            path: pathLabel,
            channel,
            message: `hashtag 數量 ${hashtags.length} 超過上限 ${hashtagLimit}`,
            evidence: hashtags.join(" "),
          });
        }
      }
    }

    // 7) 連結健康檢查
    const urls = extractUrls(content);
    for (const url of urls) {
      const normalized = normalizeUrl(url);
      if (plannedUrls.has(normalized)) {
        add({
          id: "link_planned_url",
          category: "link",
          severity: "INFO",
          path: pathLabel,
          channel,
          message: "命中 planned_urls 白名單，跳過連線檢查",
          evidence: url,
        });
        continue;
      }
      try {
        const result = await fetchFn(url);
        const status = result.status;
        if (status === 404 || status === 410) {
          add({
            id: "link_404",
            category: "link",
            severity: "BLOCK",
            path: pathLabel,
            channel,
            message: `連結回傳 ${status}：${url}`,
            evidence: url,
          });
        } else if (status === 403 || status === 429 || status >= 500) {
          add({
            id: "link_soft_failure",
            category: "link",
            severity: "WARN",
            path: pathLabel,
            channel,
            message: `連結回傳 ${status}（可能是防護或瞬斷，WARN 不阻擋）：${url}`,
            evidence: url,
          });
        } else if (status >= 400) {
          add({
            id: "link_client_error",
            category: "link",
            severity: "WARN",
            path: pathLabel,
            channel,
            message: `連結回傳 ${status}：${url}`,
            evidence: url,
          });
        } else {
          add({
            id: "link_ok",
            category: "link",
            severity: "INFO",
            path: pathLabel,
            channel,
            message: `連結健康檢查通過（${status}）：${url}`,
            evidence: url,
          });
        }
      } catch (error) {
        if (isDnsError(error)) {
          add({
            id: "link_dns_error",
            category: "link",
            severity: "BLOCK",
            path: pathLabel,
            channel,
            message: `連結 DNS 解析失敗：${url}（${error instanceof Error ? error.message : String(error)}）`,
            evidence: url,
          });
        } else if (isTimeoutError(error)) {
          add({
            id: "link_timeout",
            category: "link",
            severity: "WARN",
            path: pathLabel,
            channel,
            message: `連結檢查逾時（WARN 不阻擋）：${url}`,
            evidence: url,
          });
        } else {
          add({
            id: "link_error",
            category: "link",
            severity: "WARN",
            path: pathLabel,
            channel,
            message: `連結檢查失敗（WARN）：${url}（${error instanceof Error ? error.message : String(error)}）`,
            evidence: url,
          });
        }
      }
    }
  }

  const blockingCount = checks.filter((check) => check.severity === "BLOCK").length;
  const warnCount = checks.filter((check) => check.severity === "WARN").length;
  const verdict: GateVerdict = blockingCount > 0 ? "BLOCK" : warnCount > 0 ? "WARN" : "PASS";
  return { verdict, checks, blockingCount, warnCount };
}

export function summarizeGateResult(result: GateResult): string {
  const blocked = result.checks.filter((check) => check.severity === "BLOCK");
  const warned = result.checks.filter((check) => check.severity === "WARN");
  const lines = [
    `Gate 1A verdict=${result.verdict} (BLOCK=${result.blockingCount}, WARN=${result.warnCount})`,
  ];
  for (const check of blocked) lines.push(`[BLOCK] ${check.message}${check.evidence ? ` | ${check.evidence}` : ""}`);
  for (const check of warned) lines.push(`[WARN] ${check.message}${check.evidence ? ` | ${check.evidence}` : ""}`);
  return lines.join("\n");
}
