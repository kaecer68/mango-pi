import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { A2AArtifactRow, A2ATaskRow } from "../core/db/a2a-db";
import { checkA2AArtifactRead, verifyA2AOutputArtifact } from "../core/runtime/a2a-artifact-read";
import { repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const tenantDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-a2a-read-"));
  cleanups.push(() => fs.rmSync(tenantDir, { recursive: true, force: true }));
  const artifactDir = path.join(tenantDir, "a2a", "artifacts");
  fs.mkdirSync(artifactDir, { recursive: true });
  const bytes = Buffer.from("artifact-body");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(path.join(artifactDir, "verdict-1"), bytes);
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(repoRoot(), "core", "db", "schema.sql"), "utf8"));
  cleanups.push(() => db.close());
  const task = {
    task_id: "task-1",
    tenant_id: "demo-tenant",
    from_bot_id: "orchestrator",
    to_bot_id: "role:copywriter",
    artifact_grants_json: "[]",
  } as unknown as A2ATaskRow;
  const artifact = {
    artifact_id: "art-1",
    task_id: "task-1",
    direction: "output",
    kind: "verdict",
    tenant_id: "demo-tenant",
    brand_id: null,
    campaign_id: null,
    ref_id: "verdict-1",
    version_id: "v1",
    sha256,
    grant_source: "recipient_scope",
    created_at: "2026-12-28T00:00:00.000Z",
  } satisfies A2AArtifactRow;
  return { tenantDir, db, task, artifact, sha256, artifactDir };
}

describe("Phase 3 A2A artifact 讀取授權與完整性", () => {
  it("human console 可讀；recipient 可讀；sender policy 拒絕；檔案 tamper 失敗", () => {
    const f = setup();
    expect(
      checkA2AArtifactRead({
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        task: f.task,
        artifact: f.artifact,
        db: f.db,
      }).ok,
    ).toBe(true);
    const recipient = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: f.artifact,
      db: f.db,
      callerBotId: "role:copywriter",
    });
    expect(recipient.ok).toBe(true);
    const sender = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: f.artifact,
      db: f.db,
      callerBotId: "orchestrator",
    });
    expect(sender.ok).toBe(false);
    if (!sender.ok) expect(sender.policy_denied).toBe(true);

    fs.writeFileSync(path.join(f.artifactDir, "verdict-1"), Buffer.from("tampered"));
    const tampered = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: f.artifact,
      db: f.db,
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("A2A_ARTIFACT_INTEGRITY_FAILED");
  });

  it("input artifact 必須命中 task artifact_grants；symlink escape 拒絕", () => {
    const f = setup();
    const inputArtifact: A2AArtifactRow = {
      ...f.artifact,
      direction: "input",
      grant_source: "human_confirmed",
    };
    const denied = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: inputArtifact,
      db: f.db,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("A2A_ARTIFACT_NOT_GRANTED");

    const grantedTask = {
      ...f.task,
      artifact_grants_json: JSON.stringify([
        {
          kind: "verdict",
          tenant_id: "demo-tenant",
          brand_id: null,
          campaign_id: null,
          ref_id: "verdict-1",
          version_id: "v1",
          sha256: f.sha256,
        },
      ]),
    } as unknown as A2ATaskRow;
    expect(
      checkA2AArtifactRead({
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        task: grantedTask,
        artifact: inputArtifact,
        db: f.db,
      }).ok,
    ).toBe(true);

    const traversal = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: {
        ...f.artifact,
        brand_id: "../../other-tenant/campaigns/B/C/artifacts",
        campaign_id: "..",
      },
      db: f.db,
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.code).toBe("A2A_ARTIFACT_NOT_GRANTED");

    const outside = path.join(os.tmpdir(), `mango-outside-${crypto.randomUUID()}`);
    fs.writeFileSync(outside, Buffer.from("outside"));
    cleanups.push(() => fs.rmSync(outside, { force: true }));
    const linkPath = path.join(f.artifactDir, "escape");
    fs.symlinkSync(outside, linkPath);
    const escapedArtifact = {
      ...f.artifact,
      ref_id: "escape",
      sha256: crypto.createHash("sha256").update(Buffer.from("outside")).digest("hex"),
    };
    const escaped = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact: escapedArtifact,
      db: f.db,
    });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.code).toBe("A2A_ARTIFACT_INTEGRITY_FAILED");
  });

  it("output artifact 必須在 recipient scope、不得重用 input grant；跨 scope 與重用都拒絕", () => {
    const f = setup();
    const campaignDir = path.join(f.tenantDir, "campaigns", "nordic-roast", "cmp-1", "artifacts");
    fs.mkdirSync(campaignDir, { recursive: true });
    const bytes = Buffer.from("campaign-output");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(path.join(campaignDir, "out-1"), bytes);
    const task = {
      ...f.task,
      source_scope_json: JSON.stringify({ tenant: "demo-tenant", brand: "nordic-roast", campaign: "cmp-1" }),
      write_target_json: JSON.stringify({ tenantId: "demo-tenant", brandId: "nordic-roast", campaignId: "cmp-1" }),
    } as unknown as A2ATaskRow;
    const ref = {
      kind: "verdict",
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: "cmp-1",
      ref_id: "out-1",
      version_id: "v1",
      sha256,
    };
    expect(
      verifyA2AOutputArtifact({
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        db: f.db,
        task,
        ref,
      }).ok,
    ).toBe(true);

    const crossScope = verifyA2AOutputArtifact({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      db: f.db,
      task,
      ref: { ...ref, brand_id: "other-brand" },
    });
    expect(crossScope.ok).toBe(false);
    if (!crossScope.ok) expect(crossScope.code).toBe("A2A_ARTIFACT_NOT_GRANTED");

    const reusedTask = {
      ...task,
      artifact_grants_json: JSON.stringify([ref]),
    } as unknown as A2ATaskRow;
    const reused = verifyA2AOutputArtifact({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      db: f.db,
      task: reusedTask,
      ref,
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.code).toBe("A2A_ARTIFACT_NOT_GRANTED");

    const unscoped = verifyA2AOutputArtifact({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      db: f.db,
      task,
      ref: {
        kind: "verdict",
        tenant_id: "demo-tenant",
        brand_id: null,
        campaign_id: null,
        ref_id: "verdict-1",
        version_id: "v1",
        sha256: f.sha256,
      },
    });
    expect(unscoped.ok).toBe(false);
    if (!unscoped.ok) expect(unscoped.code).toBe("A2A_ARTIFACT_NOT_GRANTED");
  });

  it("超過 64MB 的 artifact 回 A2A_ARTIFACT_TOO_LARGE 且不做完整 hash", () => {
    const f = setup();
    const largePath = path.join(f.artifactDir, "too-large");
    const fd = fs.openSync(largePath, "w");
    try {
      fs.ftruncateSync(fd, 64 * 1024 * 1024 + 1);
    } finally {
      fs.closeSync(fd);
    }
    const artifact = {
      ...f.artifact,
      ref_id: "too-large",
      brand_id: null,
      campaign_id: null,
      sha256: "a".repeat(64),
    } satisfies A2AArtifactRow;
    const checked = checkA2AArtifactRead({
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      task: f.task,
      artifact,
      db: f.db,
    });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.code).toBe("A2A_ARTIFACT_TOO_LARGE");
  });
});
