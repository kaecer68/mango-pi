import { describe, expect, it } from "vitest";
import { createA2AWorkerLoop } from "../core/runtime/a2a-worker-loop";

describe("Phase 3 A2A worker loop", () => {
  it("tick 依序跑 queued task、maxPerTick 限制、stop 後不再跑", async () => {
    const seen: string[] = [];
    const loop = createA2AWorkerLoop({
      autoStart: false,
      maxPerTick: 1,
      listQueued: () => [
        { tenantId: "demo-tenant", taskId: "task-1" },
        { tenantId: "demo-tenant", taskId: "task-2" },
      ],
      runTask: async (target) => {
        seen.push(target.taskId);
        return { outcome: "not_found" };
      },
    });
    expect(await loop.tick()).toBe(1);
    expect(seen).toEqual(["task-1"]);
    loop.stop();
    expect(loop.isStopped()).toBe(true);
    expect(await loop.tick()).toBe(0);
    expect(seen).toEqual(["task-1"]);
  });

  it("listQueued／runTask 覽錯走 onError 不阻斷其他 task", async () => {
    const errors: string[] = [];
    const outcomes: string[] = [];
    const loop = createA2AWorkerLoop({
      autoStart: false,
      maxPerTick: 2,
      listQueued: () => [
        { tenantId: "demo-tenant", taskId: "task-1" },
        { tenantId: "demo-tenant", taskId: "task-2" },
      ],
      runTask: async (target) => {
        if (target.taskId === "task-1") throw new Error("boom");
        return { outcome: "not_found" };
      },
      onError: (target, error) => errors.push(`${target.taskId}:${(error as Error).message}`),
      onOutcome: (target) => outcomes.push(target.taskId),
    });
    expect(await loop.tick()).toBe(2);
    expect(errors).toEqual(["task-1:boom"]);
    expect(outcomes).toEqual(["task-2"]);
    loop.stop();
  });
});
