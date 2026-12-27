import { describe, expect, it } from "vitest";
import { isLoopbackHostname, startUiServer } from "../ui/server";

describe("High 2 方案 A：本機 UI loopback 信任邊界", () => {
  it("只把 loopback hostname 視為本機", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.0.0.2")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("0.0.0.0")).toBe(false);
    expect(isLoopbackHostname("192.168.1.20")).toBe(false);
    expect(isLoopbackHostname("example.com")).toBe(false);
  });

  it("非 loopback 未明確 opt-in 時拒絕啟動", async () => {
    await expect(startUiServer({ hostname: "0.0.0.0", port: 0 })).rejects.toThrow(
      /預設只允許 loopback/,
    );
    await expect(startUiServer({ hostname: "192.168.1.20", port: 0 })).rejects.toThrow(
      /--allow-remote/,
    );
  });
});
