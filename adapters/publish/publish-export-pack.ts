import fs from "node:fs";
import path from "node:path";

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

export interface ExportPackAsset {
  id: number;
  file_path: string;
  brand_id?: string;
  status?: string;
  license_type?: string;
  commercial_cleared: boolean;
  caption?: string;
  sha256?: string;
}

export interface ExportPackStage {
  stage: string;
  title?: string;
}

export interface ExportPackCopyDraft {
  path?: string;
  title?: string;
  content: string;
}

export interface PublishExportPackOptions {
  tenantId: string;
  brandId: string;
  campaignId: string;
  brandName?: string;
  positioningSummary?: string;
  copyDrafts?: ExportPackCopyDraft[];
  assets: ExportPackAsset[];
  stages?: ExportPackStage[];
  tenantDir: string;
  allowUnclearedInternal?: boolean;
  outPath?: string;
}

export interface PublishExportPackResult {
  html: string;
  outPath?: string;
  includedAssets: number;
  internalPreview: boolean;
}

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

export function publishExportPack(options: PublishExportPackOptions): PublishExportPackResult {
  const uncleared = options.assets.filter((asset) => asset.commercial_cleared !== true);
  if (uncleared.length > 0 && !options.allowUnclearedInternal) {
    const ids = uncleared.map((asset) => String(asset.id)).join(", ");
    throw new Error(
      `商業授權攔截：下列素材未取得 commercial_cleared=true，禁止產出客戶交付包（asset IDs: ${ids}）`,
    );
  }
  const internalPreview = uncleared.length > 0 && options.allowUnclearedInternal === true;
  const assetCards: string[] = [];
  for (const asset of options.assets) {
    const abs = path.isAbsolute(asset.file_path)
      ? asset.file_path
      : path.join(options.tenantDir, asset.file_path);
    let dataUri = "";
    if (fs.existsSync(abs)) {
      const buffer = fs.readFileSync(abs);
      dataUri = `data:${mimeForPath(abs)};base64,${buffer.toString("base64")}`;
    }
    assetCards.push(`<section class="asset" data-asset-id="${escapeHtml(asset.id)}">
      <h3>素材 #${escapeHtml(asset.id)}</h3>
      ${dataUri ? `<img src="${dataUri}" alt="asset ${escapeHtml(asset.id)}" />` : `<p>找不到檔案（${escapeHtml(asset.file_path)}）</p>`}
      <p class="meta">path: ${escapeHtml(asset.file_path)} · license: ${escapeHtml(asset.license_type ?? "-")} · cleared: ${asset.commercial_cleared ? "true" : "false"}</p>
      ${asset.caption ? `<p>${escapeHtml(asset.caption)}</p>` : ""}
      <label>評分（1–5）：
        <select class="asset-rating" data-asset-id="${escapeHtml(asset.id)}">
          ${[1, 2, 3, 4, 5].map((score) => `<option value="${score}">${score}★</option>`).join("")}
        </select>
      </label>
      <label>批註：<input class="asset-note" data-asset-id="${escapeHtml(asset.id)}" type="text" /></label>
    </section>`);
  }
  const copySections = (options.copyDrafts ?? [])
    .map(
      (draft) => `<article class="copy">
        <h3>${escapeHtml(draft.title ?? draft.path ?? "文案草稿")}</h3>
        <pre>${escapeHtml(draft.content)}</pre>
      </article>`,
    )
    .join("");
  const stages = options.stages ?? [
    { stage: "S0_CATALOG", title: "S0 網站盤點與產品分類" },
    { stage: "S1B_PM_PRODUCT", title: "S1B 單品定位" },
    { stage: "S2_STRATEGY", title: "S2 行銷路徑" },
    { stage: "S3_COPY", title: "S3 文案" },
    { stage: "S4_CREATIVE", title: "S4 視覺構想" },
    { stage: "S5_PRODUCTION", title: "S5 視覺成品" },
  ];
  const stageRows = stages
    .map(
      (stage) => `<tr data-stage="${escapeHtml(stage.stage)}">
        <td>${escapeHtml(stage.stage)} ${escapeHtml(stage.title ?? "")}</td>
        <td>
          <select class="stage-decision" data-stage="${escapeHtml(stage.stage)}">
            <option value="approve">核准</option>
            <option value="revise">退回修訂</option>
          </select>
          <input class="stage-note" data-stage="${escapeHtml(stage.stage)}" type="text" placeholder="批註／退回原因" />
        </td>
      </tr>`,
    )
    .join("");

  const payloadMeta = {
    tenant_id: options.tenantId,
    brand_id: options.brandId,
    campaign_id: options.campaignId,
  };
  const html = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>客戶審批包 — ${escapeHtml(options.brandName ?? options.brandId)} / ${escapeHtml(options.campaignId)}</title>
<style>
  body { margin:0; font-family: system-ui, "Noto Sans TC", "PingFang TC", sans-serif; background:#f7f8f6; color:#141c18; }
  main { max-width:1100px; margin:0 auto; padding:28px; }
  .banner { background:#7b1e1e; color:#fff; padding:14px 18px; border-radius:10px; font-weight:700; margin-bottom:18px; }
  section, article { background:#fff; border:1px solid #dce2dc; border-radius:10px; padding:16px; margin:14px 0; }
  img { max-width:100%; border-radius:8px; border:1px solid #dce2dc; }
  pre { white-space:pre-wrap; background:#f1f5f2; padding:12px; border-radius:8px; }
  .meta { color:#4b5952; font-size:13px; }
  table { width:100%; border-collapse:collapse; }
  td, th { border-bottom:1px solid #dce2dc; padding:10px; text-align:left; vertical-align:top; }
  button { background:#0f766e; color:#fff; border:0; border-radius:8px; padding:10px 16px; font-weight:700; cursor:pointer; }
  input, select { padding:6px 8px; border:1px solid #cbd5cf; border-radius:6px; }
</style>
</head>
<body>
<main>
${internalPreview ? '<div class="banner">內部預覽・未取得商業授權，禁止對外交付</div>' : ""}
<h1>客戶審批包 — ${escapeHtml(options.brandName ?? options.brandId)}</h1>
<p class="meta">Campaign: ${escapeHtml(options.campaignId)}</p>
<section id="positioning-summary">
  <h2>定位與活動摘要</h2>
  <p>${escapeHtml(options.positioningSummary ?? "")}</p>
</section>
<section id="copy-drafts">
  <h2>文案草稿</h2>
  ${copySections || "<p class=\"meta\">無文案草稿</p>"}
</section>
<section id="visual-assets">
  <h2>視覺成品預覽</h2>
  ${assetCards.join("") || '<p class="meta">無視覺素材</p>'}
</section>
<section id="stage-decisions">
  <h2>逐階段核准／退回</h2>
  <table><thead><tr><th>階段</th><th>決定與批註</th></tr></thead><tbody>${stageRows}</tbody></table>
</section>
<div style="margin:24px 0">
  <button id="export-feedback" type="button">匯出回饋 JSON（client_feedback.json）</button>
  <pre id="feedback-output" style="display:none"></pre>
</div>
<script>
(function () {
  const meta = ${JSON.stringify(payloadMeta)};
  function collectFeedback() {
    const stage_decisions = [];
    document.querySelectorAll('.stage-decision').forEach(function (select) {
      const stage = select.getAttribute('data-stage');
      const noteEl = document.querySelector('.stage-note[data-stage="' + stage + '"]');
      stage_decisions.push({
        stage: stage,
        action: select.value,
        note: noteEl ? noteEl.value : ''
      });
    });
    const asset_ratings = [];
    document.querySelectorAll('.asset-rating').forEach(function (select) {
      const assetId = Number(select.getAttribute('data-asset-id'));
      const noteEl = document.querySelector('.asset-note[data-asset-id="' + assetId + '"]');
      const rating = {
        asset_id: assetId,
        score: Number(select.value)
      };
      if (noteEl && noteEl.value) rating.notes = noteEl.value;
      asset_ratings.push(rating);
    });
    return {
      tenant_id: meta.tenant_id,
      brand_id: meta.brand_id,
      campaign_id: meta.campaign_id,
      stage_decisions: stage_decisions,
      asset_ratings: asset_ratings,
      exported_at: new Date().toISOString()
    };
  }
  document.getElementById('export-feedback').addEventListener('click', function () {
    const feedback = collectFeedback();
    const text = JSON.stringify(feedback, null, 2);
    const pre = document.getElementById('feedback-output');
    pre.style.display = 'block';
    pre.textContent = text;
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'client_feedback.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
})();
</script>
</main>
</body>
</html>`;

  if (options.outPath) {
    fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
    fs.writeFileSync(options.outPath, html, "utf8");
  }
  return {
    html,
    ...(options.outPath ? { outPath: options.outPath } : {}),
    includedAssets: options.assets.length,
    internalPreview,
  };
}
