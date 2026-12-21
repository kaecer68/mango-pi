import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ApiDeps } from "./deps";
import { apiError, assertSafeSlug, requireParam } from "./utils";
import type { RunEvent, RunStatus } from "../../shared/types";

export function registerRunRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/runs", (c) => {
    const tenantId =
      c.req.query("tenant") ?? c.req.query("tenantId") ?? c.req.query("tenant_id");
    const brandId = c.req.query("brand") ?? c.req.query("brandId") ?? c.req.query("brand_id");
    const campaignId =
      c.req.query("campaign") ?? c.req.query("campaignId") ?? c.req.query("campaign_id");
    const status = c.req.query("status");
    const limitRaw = c.req.query("limit");
    let limit = 50;
    if (limitRaw !== undefined && limitRaw !== "") {
      const parsed = Number(limitRaw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        throw apiError(400, "limit 必須為 1–500 的整數", "INVALID_PARAM");
      }
      limit = parsed;
    }
    const runs = deps.runManager.listRuns({
      ...(tenantId ? { tenantId: assertSafeSlug(tenantId, "tenant") } : {}),
      ...(brandId ? { brandId: assertSafeSlug(brandId, "brand") } : {}),
      ...(campaignId ? { campaignId: assertSafeSlug(campaignId, "campaign") } : {}),
      ...(status ? { status: status as RunStatus } : {}),
      limit,
    });
    return c.json({ ok: true, runs });
  });

  app.get("/api/runs/:runId", (c) => {
    const runId = requireParam(c, "runId", "runId");
    const run = deps.runManager.getRun(runId);
    if (!run) throw apiError(404, `找不到 run：${runId}`, "NOT_FOUND");
    return c.json({ ok: true, run, run_id: run.run_id, status: run.status });
  });

  app.get("/api/runs/:runId/events", (c) => {
    const runId = requireParam(c, "runId", "runId");
    const run = deps.runManager.getRun(runId);
    if (!run) throw apiError(404, `找不到 run：${runId}`, "NOT_FOUND");
    return streamSSE(c, async (stream) => {
      const history = deps.runManager.readEvents(runId);
      let lastSeq = 0;
      let live = false;
      const buffered: RunEvent[] = [];
      const pending: RunEvent[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = deps.runManager.subscribe(runId, (event) => {
        if (live) {
          pending.push(event);
          wake?.();
        } else {
          buffered.push(event);
        }
      });
      const writeEvent = async (event: RunEvent): Promise<void> => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        await stream.writeSSE({
          data: JSON.stringify(event),
          event: String(event.type ?? "message"),
          id: String(event.seq),
        });
      };
      let aborted = false;
      stream.onAbort(() => {
        aborted = true;
        unsubscribe();
        wake?.();
      });
      try {
        for (const event of history) await writeEvent(event);
        live = true;
        for (const event of buffered) await writeEvent(event);
        while (!aborted) {
          const current = deps.runManager.getRun(runId);
          while (pending.length > 0) {
            const event = pending.shift()!;
            await writeEvent(event);
            if (event.type === "run_end") return;
          }
          if (!current || current.status !== "running") {
            const tail = deps.runManager.readEvents(runId);
            for (const event of tail) await writeEvent(event);
            return;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = null;
              resolve();
            }, 500);
            wake = () => {
              clearTimeout(timer);
              wake = null;
              resolve();
            };
          });
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.post("/api/runs/:runId/abort", (c) => {
    const runId = requireParam(c, "runId", "runId");
    const run = deps.runManager.getRun(runId);
    if (!run) throw apiError(404, `找不到 run：${runId}`, "NOT_FOUND");
    const aborted = deps.runManager.abort(runId);
    if (!aborted) {
      return c.json(
        { ok: false, error: "run 不在執行中或已要求中止", code: "NOT_RUNNING" },
        409,
      );
    }
    return c.json({ ok: true, aborted: true, run_id: runId });
  });
}
