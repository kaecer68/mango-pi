/**
 * Phase 1 DB 測試：SQL DDL / UNIQUE / CHECK（F8/F10/D23）、舊 DB 自動補欄（§12.5）、
 * usage NULL（G1）與 bot_revisions。全部使用 in-memory SQLite 或 temp tenants；零 provider 呼叫。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { CatalogDb } from "../core/db/catalog-db";
import {
  appendBotMessages,
  createBotConversation,
  getBotConversation,
  insertBotCallJournal,
  insertBotChatRequest,
  insertBotProposal,
  listBotRevisions,
  recordBotRevision,
  recordLoadedBotRevision,
} from "../core/db/bot-db";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { repoRoot } from "./helpers/test-utils";
import { makeTempTenants } from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const schemaSql = fs.readFileSync(path.join(repoRoot(), "core", "db", "schema.sql"), "utf8");

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  return db;
}

function expectThrow(fn: () => unknown, pattern?: RegExp): void {
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
    if (pattern) {
      expect(String(error instanceof Error ? error.message : error)).toMatch(pattern);
    }
  }
  expect(threw).toBe(true);
}

describe("SQL DDL：Phase 1 bot 表可直接執行（in-memory SQLite）", () => {
  it("建立 bot_revisions / bot_conversations / bot_chat_requests / bot_messages / bot_proposals / bot_call_journal / bot_audit_log", () => {
    const db = memoryDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    for (const table of [
      "bot_revisions",
      "bot_conversations",
      "bot_chat_requests",
      "bot_messages",
      "bot_proposals",
      "bot_call_journal",
      "bot_audit_log",
    ]) {
      expect(names).toContain(table);
    }
    db.close();
  });

  it("bot_conversations CHECK：tenant 不可帶 brand/campaign；brand 必須有 brand 且 campaign 為 null；campaign 兩者都要有", () => {
    const db = memoryDb();
    const insert = (scope: string, brand: string | null, campaign: string | null, id = `c-${Math.random()}`) => {
      db.prepare(
        `INSERT INTO bot_conversations (
          conversation_id, tenant_id, bot_id, bot_revision, effective_bot_digest,
          scope_kind, brand_id, campaign_id, created_scope_key, status, created_at, updated_at
        ) VALUES (?, 'demo-tenant', 'workspace-assistant', 1, 'd', ?, ?, ?, 'key', 'open', 't', 't')`,
      ).run(id, scope, brand, campaign);
    };
    expectThrow(() => insert("tenant", "nordic-roast", null), /CHECK/i);
    expectThrow(() => insert("tenant", null, "camp-1"), /CHECK/i);
    expectThrow(() => insert("brand", null, null), /CHECK/i);
    expectThrow(() => insert("brand", "nordic-roast", "camp-1"), /CHECK/i);
    expectThrow(() => insert("campaign", "nordic-roast", null), /CHECK/i);
    expectThrow(() => insert("invalid", null, null), /CHECK/i);
    insert("tenant", null, null);
    insert("brand", "nordic-roast", null);
    insert("campaign", "nordic-roast", "camp-1");
    db.close();
  });

  it("唯一 request 實體：bot_chat_requests UNIQUE(tenant, conversation, idempotency_key)", () => {
    const db = memoryDb();
    const row = {
      tenant_id: "t",
      conversation_id: "c",
      bot_id: "workspace-assistant",
      idempotency_key: "k1",
      idempotency_digest: "d1",
      execution_binding_digest: "b1",
      expires_at: "2099-01-01T00:00:00.000Z",
    };
    insertBotChatRequest(db, row);
    expectThrow(() => insertBotChatRequest(db, { ...row, idempotency_digest: "d2" }), /UNIQUE/i);
    db.close();
  });

  it("F8：同 request user + tool + tool + assistant 多則不撞鍵；重複 (request_id, role, message_seq) 或 (conversation, seq) 被拒", () => {
    const db = memoryDb();
    const conversation = createBotConversation(db, {
      tenant_id: "t",
      bot_id: "workspace-assistant",
      bot_revision: 1,
      effective_bot_digest: "d",
      scope_kind: "tenant",
      created_scope_key: "k",
    });
    const base = {
      scope_key: "s",
      source_scope_json: "{}",
      effective_bot_digest: "d",
      idempotency_digest: "idem",
    };
    const rows = appendBotMessages(db, conversation.conversation_id, [
      { ...base, request_id: "req-1", message_seq: 0, role: "user", content_text: "hi" },
      { ...base, request_id: "req-1", message_seq: 1, role: "tool", content_text: "tool-1" },
      { ...base, request_id: "req-1", message_seq: 2, role: "tool", content_text: "tool-2" },
      { ...base, request_id: "req-1", message_seq: 3, role: "assistant", content_text: "done" },
    ]);
    expect(rows.map((row) => row.role)).toEqual(["user", "tool", "tool", "assistant"]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expectThrow(
      () =>
        appendBotMessages(db, conversation.conversation_id, [
          { ...base, request_id: "req-1", message_seq: 3, role: "assistant", content_text: "dup" },
        ]),
      /UNIQUE/i,
    );
    db.close();
  });

  it("F10：bot_call_journal UNIQUE 由非空 owner 組成（task_id nullable 不影響）；bot/orchestrator 缺 digests 被 CHECK 拒；executor 可 NULL", () => {
    const db = memoryDb();
    const base = {
      tenant_id: "t",
      owner_type: "chat" as const,
      owner_id: "req-1",
      owner_attempt_id: "att-1",
      purpose: "chat",
      call_index: 1,
      actor_type: "bot" as const,
      actor_id: "workspace-assistant",
      bot_id: "workspace-assistant",
      effective_bot_digest: "ebd",
      resolved_model_digest: "rmd",
      project_config_digest: "pcd",
      role_execution_context_digest: "rec",
      policy_digest: "pd",
      provider: "custom-openai",
      model: "m-chat",
      model_source: "bot_primary",
      fence_token: 1,
    };
    insertBotCallJournal(db, base);
    expectThrow(() => insertBotCallJournal(db, base), /UNIQUE/i);
    // nullable task_id 不弱化 UNIQUE（task_id 是 null 或非 null 都擋）
    expectThrow(() => insertBotCallJournal(db, { ...base, task_id: null, call_index: 1 }), /UNIQUE/i);
    expectThrow(() => insertBotCallJournal(db, { ...base, task_id: "task-x", call_index: 1 }), /UNIQUE/i);
    // bot actor 缺 digests → CHECK
    expectThrow(
      () => insertBotCallJournal(db, { ...base, call_index: 2, role_execution_context_digest: null }),
      /CHECK/i,
    );
    // orchestrator 缺 policy_digest → CHECK
    expectThrow(
      () =>
        insertBotCallJournal(db, {
          ...base,
          call_index: 2,
          actor_type: "orchestrator",
          actor_id: "orchestrator",
          policy_digest: null,
        }),
      /CHECK/i,
    );
    // executor 可 NULL digests（不得填假 bot digest）
    insertBotCallJournal(db, {
      ...base,
      call_index: 2,
      owner_id: "job-1",
      owner_type: "asset_job",
      actor_type: "executor",
      actor_id: "asset-indexer",
      bot_id: null,
      effective_bot_digest: null,
      role_execution_context_digest: null,
      policy_digest: null,
      model_source: "executor_alias",
      task_id: null,
    });
    db.close();
  });

  it("bot_proposals：dispatch_a2a_task 缺 recipient snapshot 任欄位被 CHECK 拒絕；一般 proposal 可插入", () => {
    const db = memoryDb();
    const base = {
      tenant_id: "t",
      bot_id: "role:copywriter",
      bot_revision: 1,
      effective_bot_digest: "ebd",
      role_execution_context_digest: "rec",
      policy_digest: "pd",
      scope_key: "s",
      source_scope_json: "{}",
      profile_id: "content-collab",
      profile_revision: 1,
      route_fingerprint: "rf",
      target_json: "{}",
      payload_json: "{}",
      confirmation_json: "{}",
      idempotency_digest: "idem",
      idempotency_key: "k1",
      expires_at: "2099-01-01T00:00:00.000Z",
    };
    insertBotProposal(db, { ...base, kind: "update_s4_copy" });
    expectThrow(() => insertBotProposal(db, { ...base, kind: "update_s4_copy", idempotency_key: "k1" }), /UNIQUE/i);
    expectThrow(
      () =>
        insertBotProposal(db, {
          ...base,
          kind: "dispatch_a2a_task",
          idempotency_key: "k2",
          bot_id: "orchestrator",
        }),
      /CHECK/i,
    );
    db.close();
  });
});

describe("舊 DB 升級：migrateBotColumns（H4 / §12.5）", () => {
  it("由舊 schema 建立的 DB 重開後自動補 usage_ledger / asset_jobs / asset_versions 欄位與 bot 表", () => {
    const temp = makeTempTenants(cleanups);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const dbPath = path.join(tenantDir, "assets", "catalog.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        campaign_id TEXT,
        task_id TEXT,
        role_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        cached_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        media_units INTEGER DEFAULT 0,
        estimated_usd REAL DEFAULT 0
      );
      CREATE TABLE asset_versions (
        version_id TEXT PRIMARY KEY,
        asset_id INTEGER NOT NULL,
        version_number INTEGER NOT NULL,
        parent_version_id TEXT,
        sha256 TEXT NOT NULL,
        file_path TEXT NOT NULL,
        media_type TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        operation TEXT NOT NULL DEFAULT 'legacy_import',
        generator_spec_json TEXT,
        qa_report_json TEXT,
        proposal_id TEXT,
        task_id TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        commercial_cleared INTEGER NOT NULL DEFAULT 0,
        license_type TEXT NOT NULL DEFAULT 'owned',
        metadata_json TEXT,
        is_current INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(asset_id, version_number)
      );
      CREATE TABLE asset_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        brand_id TEXT NOT NULL,
        campaign_id TEXT,
        asset_id INTEGER NOT NULL,
        source_version_id TEXT,
        source_sha256 TEXT,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        proposal_id TEXT,
        prompt TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        aspect_ratio TEXT,
        variant_count INTEGER NOT NULL DEFAULT 1,
        max_generations INTEGER NOT NULL DEFAULT 1,
        max_qa_checks INTEGER NOT NULL DEFAULT 1,
        cost_limit_usd REAL,
        currency TEXT NOT NULL DEFAULT 'USD',
        estimated_cost_usd REAL,
        actual_cost_usd REAL NOT NULL DEFAULT 0,
        media_units INTEGER NOT NULL DEFAULT 0,
        staging_dir TEXT,
        staging_files_json TEXT,
        committed_version_ids_json TEXT,
        qa_report_json TEXT,
        error_code TEXT,
        error_message TEXT,
        usage_recorded INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      INSERT INTO usage_ledger (timestamp, role_id, provider, model, estimated_usd)
        VALUES ('2026-01-01T00:00:00.000Z', 'copywriter', 'legacy', 'm', 0.5);
    `);
    raw.close();
    const db = CatalogDb.open(tenantDir);
    cleanups.push(() => db.close());
    const columnsOf = (table: string) =>
      (db.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
    const usageCols = columnsOf("usage_ledger");
    for (const col of [
      "actor_type",
      "actor_id",
      "bot_id",
      "bot_revision",
      "effective_bot_digest",
      "resolved_model_digest",
      "project_config_digest",
      "role_execution_context_digest",
      "policy_digest",
      "purpose",
      "model_source",
      "conversation_id",
      "request_id",
      "proposal_id",
      "a2a_task_id",
      "attempt_id",
      "call_index",
      "journal_id",
      "cost_unknown",
    ]) {
      expect(usageCols, `usage_ledger.${col}`).toContain(col);
    }
    for (const col of [
      "bot_id",
      "bot_revision",
      "effective_bot_digest",
      "resolved_model_digest",
      "project_config_digest",
      "role_execution_context_digest",
      "policy_digest",
      "conversation_id",
      "a2a_task_id",
      "purpose",
      "model_source",
      "attempt_id",
      "fence_token",
    ]) {
      expect(columnsOf("asset_jobs"), `asset_jobs.${col}`).toContain(col);
    }
    for (const col of [
      "bot_id",
      "effective_bot_digest",
      "resolved_model_digest",
      "role_execution_context_digest",
      "policy_digest",
    ]) {
      expect(columnsOf("asset_versions"), `asset_versions.${col}`).toContain(col);
    }
    const tables = (db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    expect(tables).toContain("bot_conversations");
    expect(tables).toContain("bot_call_journal");
    // 舊資料保留且不改標；新寫入可帶新欄位
    const summary = db.summarizeUsage();
    expect(summary.entries).toHaveLength(1);
    expect(summary.entries[0]!.estimated_usd).toBeCloseTo(0.5);
    const id = db.recordUsage({
      role_id: "copywriter",
      provider: "custom-openai",
      model: "m-chat",
      actor_type: "bot",
      actor_id: "role:copywriter",
      bot_id: "role:copywriter",
      role_execution_context_digest: "role-exec-digest",
      policy_digest: "policy-digest",
      purpose: "chat",
    });
    expect(id).toBeGreaterThan(0);
    // journal_id UNIQUE index（nullable 可多筆 NULL，但非 NULL 不可重複）
    db.recordUsage({ role_id: "r", provider: "p", model: "m", journal_id: "j1" });
    expectThrow(() => db.recordUsage({ role_id: "r", provider: "p", model: "m", journal_id: "j1" }), /UNIQUE/i);
    db.recordUsage({ role_id: "r", provider: "p", model: "m", journal_id: null });
    db.recordUsage({ role_id: "r", provider: "p", model: "m", journal_id: null });
  });
});

describe("recordUsage 未知成本保持 NULL（G1 / §10.1）", () => {
  it("estimated_usd 缺省 → estimated_usd NULL + cost_unknown=1；已知成本維持已知，不降級", () => {
    const temp = makeTempTenants(cleanups);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db = CatalogDb.open(tenantDir);
    cleanups.push(() => db.close());
    const unknownId = db.recordUsage({
      role_id: "copywriter",
      provider: "p",
      model: "m",
      actor_type: "bot",
      actor_id: "role:copywriter",
      bot_id: "role:copywriter",
      role_execution_context_digest: "role-exec-digest",
      policy_digest: "policy-digest",
    });
    const knownId = db.recordUsage({
      role_id: "copywriter",
      provider: "p",
      model: "m",
      estimated_usd: 0.25,
    });
    const rows = db.db
      .prepare("SELECT id, estimated_usd, cost_unknown FROM usage_ledger WHERE id IN (?, ?) ORDER BY id")
      .all(unknownId, knownId) as Array<{ id: number; estimated_usd: number | null; cost_unknown: number }>;
    expect(rows[0]!.estimated_usd).toBeNull();
    expect(rows[0]!.cost_unknown).toBe(1);
    expect(rows[1]!.estimated_usd).toBeCloseTo(0.25);
    expect(rows[1]!.cost_unknown).toBe(0);
    const summary = db.summarizeUsage();
    expect(summary.cost_unknown_entries).toBe(1);
    expect(summary.cost_unknown).toBe(true);
    expect(summary.estimated_usd).toBeCloseTo(0.25);
    expect(summary.byBot?.["role:copywriter"]?.entries).toBe(1);
    expect(summary.byActor?.["bot:role:copywriter"]?.entries).toBe(1);
    // 舊資料 0 不被擅自改標；只有 NULL 算 unknown
    db.recordUsage({ role_id: "legacy", provider: "p", model: "m", estimated_usd: 0 });
    expect(db.summarizeUsage().cost_unknown_entries).toBe(1);
  });

  it("summarizeBotUsage 以 bot_id 歸屬，舊資料以 role_id projection 相容", () => {
    const temp = makeTempTenants(cleanups);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db = CatalogDb.open(tenantDir);
    cleanups.push(() => db.close());
    db.recordUsage({
      role_id: "copywriter",
      provider: "p",
      model: "m",
      estimated_usd: 0.1,
      bot_id: "role:copywriter",
      purpose: "chat",
    });
    db.recordUsage({ role_id: "copywriter", provider: "p", model: "m", estimated_usd: 0.2 });
    db.recordUsage({
      role_id: "strategist",
      provider: "p",
      model: "m",
      estimated_usd: 0.3,
      bot_id: "role:strategist",
    });
    const summary = db.summarizeBotUsage({
      botId: "role:copywriter",
      roleIdProjection: "copywriter",
    });
    expect(summary.entries).toHaveLength(2);
    expect(summary.estimated_usd).toBeCloseTo(0.3);
    expect(summary.byPurpose?.chat?.entries).toBe(1);
  });
});

describe("bot_revisions（append-only 觀測投影）", () => {
  it("recordLoadedBotRevision / listBotRevisions；同 digest 重複 insert 不覆寫 first_seen_at", () => {
    const temp = makeTempTenants(cleanups);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const entry = loadBotEntry({ registryDir: path.join(repoRoot(), "registry"), tenantDir, botId: "role:copywriter" })!;
    expect(entry.available).toBe(true);
    if (!entry.available) return;
    const db = CatalogDb.open(tenantDir);
    cleanups.push(() => db.close());
    expect(recordLoadedBotRevision(db.db, entry.bot, "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(recordLoadedBotRevision(db.db, entry.bot, "2026-02-01T00:00:00.000Z")).toBe(false);
    const revisions = listBotRevisions(db.db, "role:copywriter");
    expect(revisions).toHaveLength(1);
    expect(revisions[0]!.first_seen_at).toBe("2026-01-01T00:00:00.000Z");
    expect(revisions[0]!.effective_bot_digest).toBe(entry.bot.effective_bot_digest);
    const snapshot = JSON.parse(revisions[0]!.sanitized_snapshot_json) as Record<string, unknown>;
    expect(String(JSON.stringify(snapshot))).not.toMatch(/api_key|secret|password/i);
    // 不同 digest → 追加第二筆
    recordBotRevision(db.db, {
      bot_id: "role:copywriter",
      effective_bot_digest: "new-digest",
      base_digest: entry.bot.base_digest,
      override_digest: entry.bot.override_digest,
      bot_revision: entry.bot.bot_revision + 1,
      sanitized_snapshot: { id: "role:copywriter" },
      section_digests: entry.bot.section_digests,
    });
    expect(listBotRevisions(db.db, "role:copywriter")).toHaveLength(2);
  });
});
