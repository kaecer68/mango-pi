import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeAppFixture(options: { serveSpa?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-spa-"));
  dirs.push(root);
  const tenantsRoot = path.join(root, "tenants");
  fs.mkdirSync(tenantsRoot, { recursive: true });
  const spaDistDir = path.join(root, "dist");
  fs.mkdirSync(path.join(spaDistDir, "static"), { recursive: true });
  fs.writeFileSync(
    path.join(spaDistDir, "index.html"),
    "<!doctype html><html><body><div id=\"root\">SPA_SHELL</div></body></html>",
    "utf8",
  );
  fs.writeFileSync(path.join(spaDistDir, "static", "app.js"), "console.log('ok');", "utf8");
  fs.writeFileSync(path.join(spaDistDir, "static", "app.css"), "body{color:red}", "utf8");
  const app = createUiApp({
    tenantsRoot,
    registryDir: path.join(process.cwd(), "registry"),
    spaDistDir,
    serveSpa: options.serveSpa,
  });
  return { app, spaDistDir };
}

describe("SPA static serving", () => {
  it("serves index.html for SPA routes and legacy SSR at /legacy", async () => {
    const { app } = makeAppFixture({ serveSpa: true });
    for (const route of [
      "/",
      "/launch",
      "/roles",
      "/skills",
      "/workflows",
      "/campaigns/demo-tenant/nordic-roast/camp-1",
    ]) {
      const res = await app.request(route);
      expect(res.status, route).toBe(200);
      const html = await res.text();
      expect(html, route).toContain("SPA_SHELL");
    }
    const legacy = await app.request("/legacy");
    expect(legacy.status).toBe(200);
    expect(await legacy.text()).toContain("MANGO-PI");
  });

  it("serveSpa:false keeps SSR at / and static files still serve with safe content types", async () => {
    const { app } = makeAppFixture({ serveSpa: false });
    const home = await app.request("/");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).not.toContain("SPA_SHELL");
    expect(html).toContain("MANGO-PI");

    const js = await app.request("/static/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    const css = await app.request("/static/app.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    const traversal = await app.request("/static/..%2Findex.html");
    expect([400, 403]).toContain(traversal.status);
    const missing = await app.request("/static/nope.js");
    expect(missing.status).toBe(404);
  });

  it("legacy campaign sub-routes are not swallowed by SPA route", async () => {
    const { app } = makeAppFixture({ serveSpa: true });
    const res = await app.request("/campaigns/demo-tenant/nordic-roast/camp-1/s0");
    expect([200, 404]).toContain(res.status);
    const html = await res.text();
    expect(html).not.toContain("SPA_SHELL");
  });
});
