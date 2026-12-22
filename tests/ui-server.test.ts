import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { CatalogDb } from "../core/db/catalog-db";
import { indexAsset } from "../core/db/asset-indexer";
import { generateMockPng } from "../adapters/image/image-mock";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";
import { startUiServer, type UiServerHandle } from "../ui/server";

const registryDir = path.join(repoRoot(), "registry");

function rawHttpStatus(port: number, rawPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: rawPath,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("UI server（hono + @hono/node-server）", () => {
  let temp: ReturnType<typeof makeTempTenantsCopy>;
  let handle: UiServerHandle;
  let engine: CampaignEngine;
  let assetClearedId = 0;
  let assetDraftId = 0;

  beforeAll(async () => {
    temp = makeTempTenantsCopy();
    const mock = createMockLLM({ s3CopyRevisions: 1 });
    engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      model: mockModel(),
      streamFn: mock.streamFn,
    });
    // camp-s0：只跑 S0 停在 waiting_gate
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId: "camp-s0",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-s0");

    // camp-copy：推進到 S3_COPY waiting_gate
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId: "camp-copy",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-copy");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-copy", "S0_CATALOG");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-copy");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-copy", "S1B_PM_PRODUCT");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-copy");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-copy", "S2_STRATEGY");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-copy");

    handle = await startUiServer({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      port: 0,
      hostname: "127.0.0.1",
      serveSpa: false,
    });
  }, 30000);

  afterAll(async () => {
    if (handle) await handle.close();
    temp?.cleanup();
  });

  it("GET / 顯示租戶與品牌資訊；POST s0 寫入 01_human_intel.json 並可選核准；S0 表單頁含 catalog", async () => {
    const home = await fetch(`${handle.url}/`);
    expect(home.status).toBe(200);
    const homeText = await home.text();
    expect(homeText).toContain("demo-tenant");
    expect(homeText).toContain("nordic-roast");
    expect(homeText).toContain("camp-copy");

    const s0Page = await fetch(`${handle.url}/campaigns/demo-tenant/nordic-roast/camp-s0/s0`);
    expect(s0Page.status).toBe(200);
    const s0Html = await s0Page.text();
    expect(s0Html).toContain("精品咖啡體驗盒");

    const res = await fetch(`${handle.url}/api/campaigns/demo-tenant/nordic-roast/camp-s0/s0`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selected_product_id: "prod_starter_box",
        target_audience: "喜歡在家手沖的咖啡愛好者",
        objections: ["擔心咖啡豆不新鮮", "不想一次買太多"],
        taboos: ["不要提到未上線功能"],
        goals: ["取得體驗盒訂購名單"],
        notes: "由 UI 表單寫入",
        approve: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.approved).toBe(true);
    const intelFile = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "campaigns",
      "nordic-roast",
      "camp-s0",
      "inputs",
      "01_human_intel.json",
    );
    expect(fs.existsSync(intelFile)).toBe(true);
    const intel = JSON.parse(fs.readFileSync(intelFile, "utf8")) as any;
    expect(intel.target_audience).toBe("喜歡在家手沖的咖啡愛好者");
    expect(intel.objections).toEqual(["擔心咖啡豆不新鮮", "不想一次買太多"]);
    const state = JSON.parse(
      fs.readFileSync(
        path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-s0", "campaign_state.json"),
        "utf8",
      ),
    ) as any;
    expect(state.stages.S0_CATALOG.status).toBe("approved");
  });

  it("POST copy/save-approve：BLOCK 回 422；安全草稿儲存核准 S3；GET copy 正確 HTML 轉義", async () => {
    const copyPage = await fetch(
      `${handle.url}/campaigns/demo-tenant/nordic-roast/camp-copy/copy`,
    );
    expect(copyPage.status).toBe(200);
    const copyHtml = await copyPage.text();
    expect(copyHtml).toContain("文案雙欄修訂器");
    const expectedReviseUrl = "/api/campaigns/demo-tenant/nordic-roast/camp-copy/revise";
    expect(copyHtml).toContain(expectedReviseUrl);
    expect(copyHtml).not.toContain("/copy/revise");

    const blocked = await fetch(
      `${handle.url}/api/campaigns/demo-tenant/nordic-roast/camp-copy/copy/save-approve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          drafts: {
            "drafts/copy_threads_01.md": "保證排名第一，立即見效！",
          },
        }),
      },
    );
    expect(blocked.status).toBe(422);
    const blockedBody = (await blocked.json()) as any;
    expect(blockedBody.verdict).toBe("BLOCK");

    const savedContent =
      "修訂版內容 <script>alert('x')</script> 安全 https://nordic-roast.example/box";
    const saved = await fetch(
      `${handle.url}/api/campaigns/demo-tenant/nordic-roast/camp-copy/copy/save-approve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          drafts: { "drafts/copy_threads_01.md": savedContent },
        }),
      },
    );
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as any;
    expect(savedBody.ok).toBe(true);
    expect(savedBody.approved).toBe(true);
    expect(savedBody.verdict).not.toBe("BLOCK");
    expect(Object.keys(savedBody.output_hashes).length).toBeGreaterThan(0);

    const draftPath = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "campaigns",
      "nordic-roast",
      "camp-copy",
      "drafts",
      "copy_threads_01.md",
    );
    expect(fs.readFileSync(draftPath, "utf8")).toBe(savedContent);

    const state = JSON.parse(
      fs.readFileSync(
        path.join(
          temp.tenantsRoot,
          "demo-tenant",
          "campaigns",
          "nordic-roast",
          "camp-copy",
          "campaign_state.json",
        ),
        "utf8",
      ),
    ) as any;
    expect(state.stages.S3_COPY.status).toBe("approved");

    const afterPage = await fetch(
      `${handle.url}/campaigns/demo-tenant/nordic-roast/camp-copy/copy`,
    );
    expect(afterPage.status).toBe(200);
    const afterHtml = await afterPage.text();
    expect(afterHtml).not.toContain("alert('x')");
    expect(afterHtml).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");

    const reviseRes = await fetch(
      `${handle.url}/api/campaigns/demo-tenant/nordic-roast/camp-copy/revise`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage: "S3_COPY", note: "請重新檢查 CTA 語氣" }),
      },
    );
    expect(reviseRes.status).toBe(200);
    const reviseBody = (await reviseRes.json()) as any;
    expect(reviseBody.ok).toBe(true);
    expect(reviseBody.stages.S3_COPY).toBe("revised");
  });

  it("GET /api/assets/:tenant 篩選、POST rate 更新與歸檔，/files 阻擋路徑穿越", async () => {
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const brandDir = path.join(tenantDir, "brands", "nordic-roast");
    const inbox = path.join(tenantDir, "assets", "inbox");
    fs.mkdirSync(inbox, { recursive: true });
    const pngA = path.join(inbox, "ui-asset-a.png");
    const pngB = path.join(inbox, "ui-asset-b.png");
    fs.writeFileSync(pngA, generateMockPng(1080, 1350, ["#090a0e", "#52f0be"]));
    fs.writeFileSync(pngB, generateMockPng(1200, 675, ["#101216", "#eec469"]));
    const db = CatalogDb.open(tenantDir);
    try {
      const a = indexAsset({
        db,
        tenantDir,
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        brandDir,
        filePath: pngA,
        status: "draft",
        sellingAxis: "pain_anxiety",
      });
      assetClearedId = a.asset.id;
      const b = indexAsset({
        db,
        tenantDir,
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        brandDir,
        filePath: pngB,
        status: "draft",
        commercialCleared: false,
        sellingAxis: "use_case",
      });
      assetDraftId = b.asset.id;
    } finally {
      db.close();
    }

    const apiRes = await fetch(
      `${handle.url}/api/assets/demo-tenant?brand=nordic-roast`,
    );
    expect(apiRes.status).toBe(200);
    const apiBody = (await apiRes.json()) as any;
    expect(apiBody.ok).toBe(true);
    expect(apiBody.assets).toHaveLength(2);

    const clearedRes = await fetch(
      `${handle.url}/api/assets/demo-tenant?brand=nordic-roast&commercialOnly=1&ratio=4:5`,
    );
    const clearedBody = (await clearedRes.json()) as any;
    expect(clearedBody.assets).toHaveLength(1);
    expect(clearedBody.assets[0].id).toBe(assetClearedId);

    const rateRes = await fetch(
      `${handle.url}/api/assets/demo-tenant/${assetDraftId}/rate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 5, notes: "UI 評分", status: "approved" }),
      },
    );
    expect(rateRes.status).toBe(200);
    const rateBody = (await rateRes.json()) as any;
    expect(rateBody.asset.human_score).toBe(5);
    expect(rateBody.asset.human_notes).toBe("UI 評分");
    expect(rateBody.asset.status).toBe("approved");
    expect(rateBody.asset.file_path).toMatch(/^assets\/approved\/nordic-roast\//);
    expect(fs.existsSync(path.join(tenantDir, rateBody.asset.file_path))).toBe(true);

    const badRate = await fetch(
      `${handle.url}/api/assets/demo-tenant/${assetDraftId}/rate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 0 }),
      },
    );
    expect(badRate.status).toBe(400);

    const assetsPage = await fetch(`${handle.url}/assets/demo-tenant?brand=nordic-roast`);
    expect(assetsPage.status).toBe(200);
    expect(await assetsPage.text()).toContain("素材庫");

    // 合法檔案可讀取
    const validRelSegments = [
      "assets",
      "approved",
      "nordic-roast",
      path.basename(rateBody.asset.file_path),
    ];
    const validFile = await fetch(
      `${handle.url}/files/demo-tenant/${validRelSegments.map(encodeURIComponent).join("/")}`,
    );
    expect(validFile.status).toBe(200);
    expect(validFile.headers.get("content-type")).toBe("image/png");
    const validBytes = Buffer.from(await validFile.arrayBuffer());
    expect([...validBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // 路徑穿越與 encoded 穿越
    const traversalRes = await fetch(
      `${handle.url}/files/demo-tenant/..%2f..%2fsecret.txt`,
    );
    expect([400, 403]).toContain(traversalRes.status);
    const rawEncodedStatus = await rawHttpStatus(
      handle.port,
      "/files/demo-tenant/%2e%2e/%2e%2e/secret.txt",
    );
    expect([400, 403]).toContain(rawEncodedStatus);
    const crossTenantStatus = await fetch(
      `${handle.url}/files/demo-tenant/..%2f..%2f..%2fother%2fsecret.png`,
    ).then((r) => r.status);
    expect([400, 403]).toContain(crossTenantStatus);

    // symlink 逃逸
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-outside-"));
    const outsideFile = path.join(outsideDir, "secret.png");
    fs.writeFileSync(outsideFile, generateMockPng(100, 100));
    const linkPath = path.join(tenantDir, "assets", "link-escape.png");
    try {
      fs.symlinkSync(outsideFile, linkPath);
      const symlinkStatus = await fetch(`${handle.url}/files/demo-tenant/assets/link-escape.png`).then(
        (r) => r.status,
      );
      expect([400, 403]).toContain(symlinkStatus);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
