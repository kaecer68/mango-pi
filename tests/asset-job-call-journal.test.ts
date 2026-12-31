/**
 * §7.5／§7.6／§10.2：recordAssetJobCall() 的 actor／journal／bot 整合與交易原子性。
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CatalogDb, type CreateAssetJobInput } from "../core/db/catalog-db";
import { makeTempTenantsCopy } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
  const db = CatalogDb.open(tenantDir);
  cleanups.push(() => db.close());
  return { tenantDir, db };
}

function createJob(
  db: CatalogDb,
  overrides: Partial<CreateAssetJobInput> = {},
): ReturnType<CatalogDb["createAssetJob"]> {
  return db.createAssetJob({
    id: "job-test",
    tenantId: "demo-tenant",
    brandId: "nordic-roast",
    campaignId: "camp-test",
    assetId: 1,
    operation: "regenerate_asset",
    idempotencyKey: "idem-test",
    prompt: "prompt",
    width: 512,
    height: 512,
    routeFingerprint: "f".repeat(64),
    profileId: "visual-asset-workspace",
    profileRevision: 1,
    ...overrides,
  });
}

function rawRows(db: CatalogDb, table: string): Array<Record<string, any>> {
  return db.db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all() as Array<Record<string, any>>;
}

describe("recordAssetJobCall：executor actor + journal + usage 同一交易（§7.6、§10.2）", () => {
  it("executor job 寫齊 asset_job_usage／bot_call_journal／usage_ledger 與 job 成本欄位", () => {
    const { db } = setup();
    const job = createJob(db);
    const ok = db.recordAssetJobCall(job.id, 0, {
      provider: "image-test",
      model: "image-model",
      mediaUnits: 2,
      estimatedUsd: 0.03,
      costKnown: true,
    });
    expect(ok).toBe(true);

    const usage = rawRows(db, "usage_ledger");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      role_id: "image-adapter",
      provider: "image-test",
      model: "image-model",
      media_units: 2,
      actor_type: "executor",
      actor_id: "image-adapter",
      bot_id: null,
      bot_revision: null,
      effective_bot_digest: null,
      role_execution_context_digest: null,
      policy_digest: null,
      purpose: "asset_generation",
      model_source: "executor_alias",
      call_index: 0,
      cost_unknown: 0,
    });
    expect(Number(usage[0].estimated_usd)).toBeCloseTo(0.03);

    const journal = rawRows(db, "bot_call_journal");
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      tenant_id: "demo-tenant",
      owner_type: "asset_job",
      owner_id: job.id,
      asset_job_id: job.id,
      actor_type: "executor",
      actor_id: "image-adapter",
      bot_id: null,
      effective_bot_digest: null,
      role_execution_context_digest: null,
      policy_digest: null,
      purpose: "asset_generation",
      model_source: "executor_alias",
      provider: "image-test",
      model: "image-model",
      status: "finished",
      call_index: 0,
      fence_token: 0,
      media_units: 2,
      cost_unknown: 0,
    });
    expect(Number(journal[0].estimated_usd)).toBeCloseTo(0.03);
    expect(journal[0].started_at).toBeTruthy();
    expect(journal[0].finished_at).toBeTruthy();
    expect(usage[0].journal_id).toBe(journal[0].journal_id);
    expect(Number(journal[0].usage_ledger_id)).toBe(Number(usage[0].id));
    expect(typeof journal[0].provider_idempotency_key).toBe("string");
    expect(journal[0].provider_idempotency_key.length).toBeGreaterThan(16);

    const after = db.getAssetJob(job.id)!;
    expect(after.usage_recorded).toBe(true);
    expect(after.actual_cost_usd).toBeCloseTo(0.03);
    expect(after.actual_cost_unknown).toBe(false);
    expect(after.media_units).toBe(2);
    expect(rawRows(db, "asset_job_usage")).toHaveLength(1);
  });

  it("bot actor job：寫入 bot_id／digests／model_source，role_execution_context_digest 與 journal/usage 一致", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-bot", idempotencyKey: "idem-bot" });
    db.updateAssetJob(job.id, {
      bot_id: "role:copywriter",
      bot_revision: 3,
      effective_bot_digest: "ebd-1",
      resolved_model_digest: "rmd-1",
      project_config_digest: "pcd-1",
      role_execution_context_digest: "rec-1",
      policy_digest: "pol-1",
      conversation_id: "conv-1",
      a2a_task_id: "task-1",
      purpose: "execute",
      model_source: "bot_purpose_override",
      attempt_id: "att-9",
    });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "custom-openai",
        model: "m-exec",
        mediaUnits: 1,
        estimatedUsd: 0.02,
        costKnown: true,
      }),
    ).toBe(true);

    const usage = rawRows(db, "usage_ledger")[0]!;
    expect(usage).toMatchObject({
      role_id: "copywriter",
      actor_type: "bot",
      actor_id: "role:copywriter",
      bot_id: "role:copywriter",
      bot_revision: 3,
      effective_bot_digest: "ebd-1",
      resolved_model_digest: "rmd-1",
      project_config_digest: "pcd-1",
      role_execution_context_digest: "rec-1",
      policy_digest: "pol-1",
      purpose: "execute",
      model_source: "bot_purpose_override",
      conversation_id: "conv-1",
      a2a_task_id: "task-1",
      attempt_id: "att-9",
      call_index: 0,
    });
    const journal = rawRows(db, "bot_call_journal")[0]!;
    expect(journal).toMatchObject({
      owner_type: "asset_job",
      owner_id: job.id,
      owner_attempt_id: "att-9",
      actor_type: "bot",
      actor_id: "role:copywriter",
      bot_id: "role:copywriter",
      effective_bot_digest: "ebd-1",
      resolved_model_digest: "rmd-1",
      project_config_digest: "pcd-1",
      role_execution_context_digest: "rec-1",
      policy_digest: "pol-1",
      purpose: "execute",
      model_source: "bot_purpose_override",
      conversation_id: "conv-1",
      task_id: "task-1",
      status: "finished",
    });
    expect(journal.journal_id).toBe(usage.journal_id);
    expect(Number(journal.usage_ledger_id)).toBe(Number(usage.id));
  });

  it("orchestrator bot job → actor_type=orchestrator、role_id=orchestrator，仍需兩個 digests", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-orch", idempotencyKey: "idem-orch" });
    db.updateAssetJob(job.id, {
      bot_id: "orchestrator",
      effective_bot_digest: "ebd-orch",
      role_execution_context_digest: "rec-orch",
      policy_digest: "pol-orch",
      purpose: "execute",
      model_source: "bot_primary",
    });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "custom-openai",
        model: "m-orch",
        mediaUnits: 1,
        estimatedUsd: 0.01,
        costKnown: true,
      }),
    ).toBe(true);
    const usage = rawRows(db, "usage_ledger")[0]!;
    const journal = rawRows(db, "bot_call_journal")[0]!;
    expect(usage.actor_type).toBe("orchestrator");
    expect(usage.actor_id).toBe("orchestrator");
    expect(usage.role_id).toBe("orchestrator");
    expect(usage.bot_id).toBe("orchestrator");
    expect(journal.actor_type).toBe("orchestrator");
    expect(journal.role_execution_context_digest).toBe("rec-orch");
    expect(journal.policy_digest).toBe("pol-orch");
  });

  it("executor job 有 role/policy context 時填兩個 digest；bot 欄仍為 NULL", () => {
    const { db } = setup();
    const job = createJob(db, {
      id: "job-exec-ctx",
      idempotencyKey: "idem-exec-ctx",
      resolvedModelDigest: "rmd-alias",
      roleExecutionContextDigest: "rec-exec",
      policyDigest: "pol-exec",
      purpose: "execute",
      modelSource: "executor_alias",
      effectiveBotDigest: "must-not-be-written",
      botRevision: 7,
    });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "image-test",
        model: "m",
        mediaUnits: 1,
        estimatedUsd: 0.01,
        costKnown: true,
      }),
    ).toBe(true);
    const usage = rawRows(db, "usage_ledger")[0]!;
    const journal = rawRows(db, "bot_call_journal")[0]!;
    expect(usage.actor_type).toBe("executor");
    expect(usage.bot_id).toBeNull();
    expect(usage.bot_revision).toBeNull();
    expect(usage.effective_bot_digest).toBeNull();
    expect(usage.resolved_model_digest).toBe("rmd-alias");
    expect(usage.role_execution_context_digest).toBe("rec-exec");
    expect(usage.policy_digest).toBe("pol-exec");
    expect(journal.actor_type).toBe("executor");
    expect(journal.bot_id).toBeNull();
    expect(journal.effective_bot_digest).toBeNull();
    expect(journal.role_execution_context_digest).toBe("rec-exec");
    expect(journal.policy_digest).toBe("pol-exec");
  });
});

describe("recordAssetJobCall：未知成本與重複呼叫", () => {
  it("未知成本維持 NULL + cost_unknown=1（不得寫 0）", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-unknown", idempotencyKey: "idem-unknown" });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "image-test",
        model: "m",
        mediaUnits: 3,
        estimatedUsd: null,
        costKnown: false,
      }),
    ).toBe(true);
    const jobUsage = rawRows(db, "asset_job_usage")[0]!;
    expect(jobUsage.estimated_usd).toBeNull();
    expect(Number(jobUsage.cost_known)).toBe(0);
    const usage = rawRows(db, "usage_ledger")[0]!;
    expect(usage.estimated_usd).toBeNull();
    expect(Number(usage.cost_unknown)).toBe(1);
    const journal = rawRows(db, "bot_call_journal")[0]!;
    expect(journal.estimated_usd).toBeNull();
    expect(Number(journal.cost_unknown)).toBe(1);
    const after = db.getAssetJob(job.id)!;
    expect(after.actual_cost_usd).toBe(0);
    expect(after.actual_cost_unknown).toBe(true);
    expect(after.media_units).toBe(3);
  });

  it("已知成本為 0 不得被當成 unknown", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-zero", idempotencyKey: "idem-zero" });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "image-test",
        model: "m",
        mediaUnits: 0,
        estimatedUsd: 0,
        costKnown: true,
      }),
    ).toBe(true);
    const usage = rawRows(db, "usage_ledger")[0]!;
    expect(Number(usage.estimated_usd)).toBe(0);
    expect(Number(usage.cost_unknown)).toBe(0);
    const journal = rawRows(db, "bot_call_journal")[0]!;
    expect(Number(journal.estimated_usd)).toBe(0);
    expect(Number(journal.cost_unknown)).toBe(0);
    expect(db.getAssetJob(job.id)!.actual_cost_unknown).toBe(false);
  });

  it("同一 (job_id, variant_index) 重複呼叫回傳 false，且不新增任何 usage/journal", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-dup", idempotencyKey: "idem-dup" });
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "image-test",
        model: "m",
        mediaUnits: 1,
        estimatedUsd: 0.01,
        costKnown: true,
      }),
    ).toBe(true);
    expect(
      db.recordAssetJobCall(job.id, 0, {
        provider: "image-test",
        model: "m",
        mediaUnits: 1,
        estimatedUsd: 0.01,
        costKnown: true,
      }),
    ).toBe(false);
    expect(rawRows(db, "asset_job_usage")).toHaveLength(1);
    expect(rawRows(db, "usage_ledger")).toHaveLength(1);
    expect(rawRows(db, "bot_call_journal")).toHaveLength(1);
    expect(db.getAssetJob(job.id)!.actual_cost_usd).toBeCloseTo(0.01);
  });
});

describe("recordAssetJobCall：fail closed 與交易原子性", () => {
  it("bot actor 缺 role/policy digest → throw 且零寫入", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-invalid-bot", idempotencyKey: "idem-invalid-bot" });
    db.updateAssetJob(job.id, {
      bot_id: "role:copywriter",
      bot_revision: 1,
      effective_bot_digest: "ebd",
      role_execution_context_digest: null,
      policy_digest: "pol",
      model_source: "bot_primary",
    });
    expect(() =>
      db.recordAssetJobCall(job.id, 0, {
        provider: "custom-openai",
        model: "m",
        mediaUnits: 1,
        estimatedUsd: 0.01,
        costKnown: true,
      }),
    ).toThrow(/role_execution_context_digest/);
    expect(rawRows(db, "asset_job_usage")).toHaveLength(0);
    expect(rawRows(db, "usage_ledger")).toHaveLength(0);
    expect(rawRows(db, "bot_call_journal")).toHaveLength(0);
    const after = db.getAssetJob(job.id)!;
    expect(after.usage_recorded).toBe(false);
    expect(after.actual_cost_usd).toBe(0);
  });

  it("usage_ledger 寫入失敗 → 整筆 rollback（asset_job_usage/journal/job 成本皆不落地）", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-fail", idempotencyKey: "idem-fail" });
    db.db.exec(
      "CREATE TRIGGER fail_usage_insert BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(ABORT, 'injected usage failure'); END;",
    );
    try {
      expect(() =>
        db.recordAssetJobCall(job.id, 0, {
          provider: "image-test",
          model: "m",
          mediaUnits: 2,
          estimatedUsd: 0.04,
          costKnown: true,
        }),
      ).toThrow(/injected usage failure/);
    } finally {
      db.db.exec("DROP TRIGGER fail_usage_insert");
    }
    expect(rawRows(db, "asset_job_usage")).toHaveLength(0);
    expect(rawRows(db, "usage_ledger")).toHaveLength(0);
    expect(rawRows(db, "bot_call_journal")).toHaveLength(0);
    const after = db.getAssetJob(job.id)!;
    expect(after.usage_recorded).toBe(false);
    expect(after.actual_cost_usd).toBe(0);
    expect(after.actual_cost_unknown).toBe(false);
    expect(after.media_units).toBe(0);
  });

  it("journal 寫入失敗 → usage_ledger 與 asset_job_usage 一併 rollback", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-fail-journal", idempotencyKey: "idem-fail-journal" });
    db.db.exec(
      "CREATE TRIGGER fail_journal_insert BEFORE INSERT ON bot_call_journal BEGIN SELECT RAISE(ABORT, 'injected journal failure'); END;",
    );
    try {
      expect(() =>
        db.recordAssetJobCall(job.id, 0, {
          provider: "image-test",
          model: "m",
          mediaUnits: 1,
          estimatedUsd: 0.01,
          costKnown: true,
        }),
      ).toThrow(/injected journal failure/);
    } finally {
      db.db.exec("DROP TRIGGER fail_journal_insert");
    }
    expect(rawRows(db, "asset_job_usage")).toHaveLength(0);
    expect(rawRows(db, "usage_ledger")).toHaveLength(0);
    expect(rawRows(db, "bot_call_journal")).toHaveLength(0);
    expect(db.getAssetJob(job.id)!.usage_recorded).toBe(false);
  });

  it("guard CAS：job 狀態／fence 不符時仍記成本但不寫 staging patch", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-guard", idempotencyKey: "idem-guard" });
    db.transitionAssetJob(job.id, ["planned"], "generating", {});
    const ok = db.recordAssetJobCall(
      job.id,
      0,
      {
        provider: "image-test",
        model: "m",
        mediaUnits: 1,
        estimatedUsd: 0.02,
        costKnown: true,
        guard: { status: "generating", fenceToken: 99 },
      },
      {
        staging_files: ["assets/staging/job-guard/x.png"],
        staging_manifest: [{ path: "assets/staging/job-guard/x.png", mimeType: "image/png" }],
      },
    );
    expect(ok).toBe(true);
    const after = db.getAssetJob(job.id)!;
    expect(after.staging_files).toHaveLength(0);
    expect(after.staging_manifest).toHaveLength(0);
    expect(after.usage_recorded).toBe(true);
    expect(after.actual_cost_usd).toBeCloseTo(0.02);
  });
});


describe("W5：付費呼叫 started → finished／unknown 的可對帳 journal", () => {
  it("begin 先寫 started（無 usage），finish 才補 finished＋usage＋job 成本；同 call 不可重複 begin", () => {
    const { db } = setup();
    const job = createJob(db, { id: "job-w5-lifecycle", idempotencyKey: "idem-w5-lifecycle" });
    const journalId = db.beginAssetJobCall(job.id, 0, {
      provider: "image-test",
      model: "image-model",
    });
    expect(journalId).toBeTruthy();
    let journal = rawRows(db, "bot_call_journal")[0]!;
    expect(journal.status).toBe("started");
    expect(journal.finished_at).toBeNull();
    expect(Number(journal.cost_unknown)).toBe(1);
    expect(rawRows(db, "asset_job_usage")).toHaveLength(0);
    expect(rawRows(db, "usage_ledger")).toHaveLength(0);
    expect(db.getAssetJob(job.id)!.usage_recorded).toBe(false);

    expect(
      db.beginAssetJobCall(job.id, 0, { provider: "image-test", model: "image-model" }),
    ).toBeNull();
    expect(rawRows(db, "bot_call_journal")).toHaveLength(1);

    const finished = db.finishAssetJobCall(journalId!, job.id, 0, {
      provider: "image-test",
      model: "image-model",
      mediaUnits: 2,
      estimatedUsd: 0.04,
      costKnown: true,
    });
    expect(finished).toBe(true);
    journal = rawRows(db, "bot_call_journal")[0]!;
    expect(journal.status).toBe("finished");
    expect(journal.started_at).toBeTruthy();
    expect(journal.finished_at).toBeTruthy();
    expect(Number(journal.estimated_usd)).toBeCloseTo(0.04);
    expect(Number(journal.cost_unknown)).toBe(0);
    expect(rawRows(db, "asset_job_usage")).toHaveLength(1);
    expect(rawRows(db, "usage_ledger")).toHaveLength(1);
    const after = db.getAssetJob(job.id)!;
    expect(after.actual_cost_unknown).toBe(false);
    expect(after.actual_cost_usd).toBeCloseTo(0.04);
    expect(after.media_units).toBe(2);
  });

  it("adapter 失敗標 unknown；crash 留下的 started 由 reconcile 標 unknown 並寫未知成本，不假裝 0", () => {
    const { db } = setup();
    const failedJob = createJob(db, { id: "job-w5-failed", idempotencyKey: "idem-w5-failed" });
    const failedJournal = db.beginAssetJobCall(failedJob.id, 0, {
      provider: "image-test",
      model: "image-model",
    });
    expect(
      db.markAssetJobCallUnknown(failedJournal!, { errorCode: "ADAPTER_ERROR" }),
    ).toBe(true);
    const failedPhase = rawRows(db, "bot_call_journal").find(
      (row) => row.journal_id === failedJournal,
    )!;
    expect(failedPhase.status).toBe("unknown");
    expect(Number(failedPhase.cost_unknown)).toBe(1);
    expect(failedPhase.estimated_usd).toBeNull();
    expect(failedPhase.error_code).toBe("ADAPTER_ERROR");
    const failedUsage = rawRows(db, "usage_ledger").find(
      (row) => row.task_id === failedJob.id,
    )!;
    expect(failedUsage.estimated_usd).toBeNull();
    expect(Number(failedUsage.cost_unknown)).toBe(1);
    expect(db.getAssetJob(failedJob.id)!.actual_cost_unknown).toBe(true);
    expect(db.getAssetJob(failedJob.id)!.actual_cost_usd).toBe(0);

    const crashJob = createJob(db, { id: "job-w5-crash", idempotencyKey: "idem-w5-crash" });
    db.transitionAssetJob(crashJob.id, ["planned"], "generating", {});
    const crashJournal = db.beginAssetJobCall(crashJob.id, 0, {
      provider: "image-test",
      model: "image-model",
    });
    expect(crashJournal).toBeTruthy();
    const changed = db.reconcileAssetJobCallJournals({ jobId: crashJob.id });
    expect(changed).toBe(1);
    const crashPhase = rawRows(db, "bot_call_journal").find(
      (row) => row.journal_id === crashJournal,
    )!;
    expect(crashPhase.status).toBe("unknown");
    expect(crashPhase.error_code).toBe("ASSET_JOB_CALL_INTERRUPTED");
    expect(Number(crashPhase.cost_unknown)).toBe(1);
    expect(db.getAssetJob(crashJob.id)!.actual_cost_unknown).toBe(true);
    expect(
      rawRows(db, "usage_ledger").filter(
        (row) => row.task_id === crashJob.id && Number(row.cost_unknown) === 1,
      ),
    ).toHaveLength(1);
  });
});
