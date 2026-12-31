import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import { buildRoleReadinessReport } from "../../core/runtime/role-readiness";
import {
  apiError,
  assertSafeSlug,
  isPlainObject,
  pickString,
  readJsonBody,
  requireString,
  resolveInside,
  writeTextAtomic,
} from "./utils";

interface BackupFileEntry {
  tenant: string;
  path: string;
  content: string;
}

interface BackupSnapshot extends Record<string, unknown> {
  id: string;
  created_at: string;
  note: string;
  tenant_count: number;
  tenants: string[];
  files: BackupFileEntry[];
}

function currentTenantsRoot(deps: ApiDeps): string {
  return deps.getTenantsRoot ? deps.getTenantsRoot() : deps.tenantsRoot;
}

function backupsDirOf(root: string): string {
  return path.join(root, "_backups");
}

function tenantIdsAt(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== "_backups" &&
        !entry.name.startsWith(".") &&
        fs.existsSync(path.join(root, entry.name, "tenant.yaml")),
    )
    .map((entry) => entry.name)
    .sort();
}

function collectTenantFiles(tenantDir: string): string[] {
  const collected = new Set<string>();
  const addIfFile = (rel: string): void => {
    const abs = path.join(tenantDir, rel);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isFile() && !stat.isSymbolicLink()) collected.add(rel.split(path.sep).join("/"));
    } catch {
      // absent
    }
  };
  const walk = (relDir: string, maxDepth = 5): void => {
    const absDir = path.join(tenantDir, relDir);
    if (!fs.existsSync(absDir)) return;
    if (fs.lstatSync(absDir).isSymbolicLink()) return;
    const walkRec = (currentRel: string, depth: number): void => {
      if (depth > maxDepth) return;
      const currentAbs = path.join(tenantDir, currentRel);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const childRel = path.join(currentRel, entry.name);
        const childAbs = path.join(tenantDir, childRel);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walkRec(childRel, depth + 1);
        else if (entry.isFile()) addIfFile(childRel);
      }
    };
    walkRec(relDir, 0);
  };

  for (const rel of ["tenant.yaml", "evolutions.json", "intel_bank.json"]) addIfFile(rel);
  walk("overrides");
  const brandsDir = path.join(tenantDir, "brands");
  if (fs.existsSync(brandsDir)) {
    for (const entry of fs.readdirSync(brandsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const rel of [
        "brand.yaml",
        "gate-rules.yaml",
        "harness.yaml",
        "design-tokens.json",
        "strategy_weights.json",
        "product-marketing.md",
        "products/catalog.json",
      ]) {
        addIfFile(path.join("brands", entry.name, rel));
      }
      const productsDir = path.join(brandsDir, entry.name, "products");
      if (fs.existsSync(productsDir)) {
        for (const pEntry of fs.readdirSync(productsDir, { withFileTypes: true })) {
          if (pEntry.isFile() && pEntry.name.endsWith(".json")) {
            addIfFile(path.join("brands", entry.name, "products", pEntry.name));
          }
        }
      }
    }
  }
  // intel_bank 索引（campaign 根目錄或 artifacts 下）
  const campaignsDir = path.join(tenantDir, "campaigns");
  if (fs.existsSync(campaignsDir)) {
    const walkIntel = (current: string, depth: number): void => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(current, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walkIntel(abs, depth + 1);
        else if (entry.isFile() && entry.name === "intel_bank.json") {
          const rel = path.relative(tenantDir, abs).split(path.sep).join("/");
          collected.add(rel);
        }
      }
    };
    walkIntel(campaignsDir, 0);
  }
  return [...collected].sort();
}

function listBackupFiles(root: string): {
  id: string;
  created_at: string;
  size_bytes: number;
  note: string;
  tenant_count: number;
  tenants?: string[];
  file: string;
}[] {
  const dir = backupsDirOf(root);
  if (!fs.existsSync(dir)) return [];
  const realDir = fs.realpathSync(dir);
  const out: {
    id: string;
    created_at: string;
    size_bytes: number;
    note: string;
    tenant_count: number;
    tenants?: string[];
    file: string;
  }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const abs = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(abs);
      const real = fs.realpathSync(abs);
      if (!real.startsWith(realDir + path.sep)) continue;
      let parsed: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
        if (isPlainObject(raw)) parsed = raw;
      } catch {
        // list broken file metadata minimally
      }
      const id =
        pickString(parsed.id) ?? entry.name.replace(/\.json$/, "");
      out.push({
        id,
        created_at:
          pickString(parsed.created_at) ?? stat.mtime.toISOString(),
        size_bytes: stat.size,
        note: pickString(parsed.note) ?? "",
        tenant_count:
          typeof parsed.tenant_count === "number"
            ? parsed.tenant_count
            : Array.isArray(parsed.tenants)
              ? parsed.tenants.length
              : 0,
        ...(Array.isArray(parsed.tenants)
          ? { tenants: parsed.tenants.filter((t): t is string => typeof t === "string") }
          : {}),
        file: entry.name,
      });
    } catch {
      // skip unreadable
    }
  }
  out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return out;
}

export function registerSetupRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/setup/role-readiness", (c) => {
    const tenant = requireString(pickString(c.req.query("tenant")), "tenant");
    const report = buildRoleReadinessReport({
      tenant,
      tenantsRoot: currentTenantsRoot(deps),
      registryDir: deps.registryDir,
      configPath: deps.configPath,
      credentialsPath: deps.credentialsPath,
      modelCatalogCachePath: deps.modelCatalogCachePath,
      env: deps.providerCenterEnv ?? {},
    });
    return c.json({ ok: true, ...report });
  });

  app.get("/api/setup/storage", (c) => {
    const root = currentTenantsRoot(deps);
    return c.json({
      ok: true,
      tenantsRoot: root,
      path: root,
      exists: fs.existsSync(root),
      is_directory: fs.existsSync(root) ? fs.statSync(root).isDirectory() : false,
    });
  });

  app.put("/api/setup/storage", async (c) => {
    const body = await readJsonBody(c);
    const rawPath = requireString(
      body.tenantsRoot ?? body.tenants_root ?? body.path ?? body.root,
      "tenantsRoot",
    ).trim();
    if (rawPath.includes("\u0000")) {
      throw apiError(400, "tenantsRoot 不合法", "PATH_TRAVERSAL");
    }
    const normalizedParts = rawPath.replace(/\\/g, "/").split("/");
    if (normalizedParts.some((part) => part === "..")) {
      throw apiError(400, "tenantsRoot 禁止包含 .. 路徑穿越", "PATH_TRAVERSAL");
    }
    const resolved = path.resolve(rawPath);
    if (fs.existsSync(resolved)) {
      const lstat = fs.lstatSync(resolved);
      if (lstat.isSymbolicLink()) {
        throw apiError(400, "tenantsRoot 不可指向 symlink", "PATH_TRAVERSAL");
      }
      if (!lstat.isDirectory()) {
        throw apiError(400, "tenantsRoot 必須是目錄路徑", "INVALID_BODY");
      }
    }
    if (deps.setTenantsRoot) {
      deps.setTenantsRoot(resolved);
    } else {
      deps.tenantsRoot = resolved;
      (deps.workspace as unknown as { tenantsRoot: string }).tenantsRoot = resolved;
      (deps.engine.workspace as unknown as { tenantsRoot: string }).tenantsRoot = resolved;
      (deps.runManager as unknown as { tenantsRoot: string }).tenantsRoot = resolved;
    }
    return c.json({
      ok: true,
      tenantsRoot: resolved,
      tenants_root: resolved,
      path: resolved,
      exists: fs.existsSync(resolved),
    });
  });

  app.post("/api/setup/backup", async (c) => {
    const body = await readJsonBody(c);
    const root = currentTenantsRoot(deps);
    const tenantRaw = pickString(body.tenant, body.tenant_id, body.tenantId);
    let tenants: string[];
    if (tenantRaw) {
      const tenant = assertSafeSlug(tenantRaw, "tenant");
      if (!fs.existsSync(path.join(root, tenant, "tenant.yaml"))) {
        throw apiError(404, `找不到租戶：${tenant}`, "NOT_FOUND");
      }
      tenants = [tenant];
    } else {
      tenants = tenantIdsAt(root);
    }
    const files: BackupFileEntry[] = [];
    for (const tenant of tenants) {
      const tenantDir = path.join(root, tenant);
      for (const rel of collectTenantFiles(tenantDir)) {
        const abs = resolveInside(tenantDir, rel, "backup path");
        try {
          const stat = fs.lstatSync(abs);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          files.push({ tenant, path: rel, content: fs.readFileSync(abs, "utf8") });
        } catch {
          // skip disappeared
        }
      }
    }
    const createdAt = new Date().toISOString();
    const id = `backup-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 7)}`;
    const note = pickString(body.note) ?? "";
    const snapshot: BackupSnapshot = {
      id,
      created_at: createdAt,
      note,
      tenant_count: tenants.length,
      tenants,
      files,
    };
    const dir = backupsDirOf(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.json`);
    writeTextAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`);
    const size = fs.statSync(file).size;
    const backupMeta = {
      id,
      created_at: createdAt,
      size_bytes: size,
      note,
      tenant_count: tenants.length,
      tenants,
    };
    return c.json({ ok: true, ...backupMeta, backup: backupMeta });
  });

  app.get("/api/setup/backups", (c) => {
    const root = currentTenantsRoot(deps);
    const backups = listBackupFiles(root);
    return c.json({
      ok: true,
      backups_dir: backupsDirOf(root),
      backups,
    });
  });

  app.post("/api/setup/restore", async (c) => {
    const body = await readJsonBody(c);
    const rawId = requireString(body.backup_id ?? body.backupId ?? body.id, "backup_id").trim();
    if (
      rawId.includes("/") ||
      rawId.includes("\\") ||
      rawId.includes("..") ||
      rawId.includes("\u0000") ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawId)
    ) {
      throw apiError(400, "backup_id 不合法（禁止路徑穿越）", "PATH_TRAVERSAL");
    }
    const id = assertSafeSlug(rawId, "backup_id");
    const root = currentTenantsRoot(deps);
    const dir = backupsDirOf(root);
    const file = path.join(dir, `${id}.json`);
    if (!fs.existsSync(file)) {
      throw apiError(404, `找不到備份快照：${id}`, "NOT_FOUND");
    }
    const realDir = fs.realpathSync(dir);
    const realFile = fs.realpathSync(file);
    if (!realFile.startsWith(realDir + path.sep) || !fs.statSync(realFile).isFile()) {
      throw apiError(400, "備份檔案路徑不合法", "PATH_TRAVERSAL");
    }
    let snapshot: Record<string, unknown>;
    try {
      const parsed = JSON.parse(fs.readFileSync(realFile, "utf8")) as unknown;
      if (!isPlainObject(parsed)) throw new Error("not object");
      snapshot = parsed;
    } catch {
      throw apiError(400, "備份快照格式損毀", "INVALID_BACKUP");
    }
    const files = Array.isArray(snapshot.files) ? snapshot.files : [];
    const restoredTenants = new Set<string>();
    let restoredFiles = 0;
    let skippedFiles = 0;
    for (const item of files) {
      if (!isPlainObject(item)) {
        skippedFiles += 1;
        continue;
      }
      const tenantRaw = pickString(item.tenant);
      const relRaw = pickString(item.path);
      const content = item.content;
      if (!tenantRaw || !relRaw || typeof content !== "string") {
        skippedFiles += 1;
        continue;
      }
      let tenant: string;
      try {
        tenant = assertSafeSlug(tenantRaw, "backup tenant");
      } catch {
        throw apiError(400, "備份內含不合法租戶路徑", "PATH_TRAVERSAL");
      }
      const tenantDir = path.join(root, tenant);
      if (fs.existsSync(tenantDir) && fs.lstatSync(tenantDir).isSymbolicLink()) {
        throw apiError(400, "備份還原目標租戶目錄不可為 symlink", "PATH_TRAVERSAL");
      }
      const abs = resolveInside(tenantDir, relRaw, "backup file path");
      // 避免任何寫入落入 _backups 或其他租戶樹外
      const rootAbs = path.resolve(root);
      const absNormalized = path.resolve(abs);
      if (
        !absNormalized.startsWith(path.join(rootAbs, tenant) + path.sep) ||
        absNormalized.split(path.sep).includes("..")
      ) {
        throw apiError(400, "備份內含路徑穿越", "PATH_TRAVERSAL");
      }
      fs.mkdirSync(path.dirname(absNormalized), { recursive: true });
      writeTextAtomic(absNormalized, content);
      restoredTenants.add(tenant);
      restoredFiles += 1;
    }
    return c.json({
      ok: true,
      backup_id: id,
      restored_tenants: [...restoredTenants].sort(),
      restored_files: restoredFiles,
      skipped_files: skippedFiles,
    });
  });
}
