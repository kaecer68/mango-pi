import { describe, expect, it } from "vitest";
import { probeSite, type SiteProbeFetcher } from "../core/adapters/site-probe";

const HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
  <title>Nordic Roast &amp; Co</title>
  <meta name="description" content="精品咖啡體驗盒與雙週續訂" />
</head>
<body>
  <h1>精品咖啡體驗盒</h1>
  <h2>雙週續訂</h2>
  <a href="/box">體驗盒</a>
  <a href="/box#detail">體驗盒重複連結</a>
  <a href="https://external.example/guide">外部指南</a>
  <a href="mailto:hello@nordic-roast.example">Email</a>
  <a href="javascript:void(0)">忽略</a>
</body>
</html>`;

describe("site-probe deterministic probe", () => {
  it("離線 fetcher 解析 title、meta、headings 與內外部連結摘要", async () => {
    const calls: string[] = [];
    const fetcher: SiteProbeFetcher = async (url) => {
      calls.push(url);
      return {
        status: 200,
        url: "https://nordic-roast.example/",
        text: async () => HTML,
      };
    };
    const result = await probeSite("https://nordic-roast.example/", {
      fetcher,
      maxLinks: 20,
    });
    expect(calls).toEqual(["https://nordic-roast.example/"]);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.title).toBe("Nordic Roast & Co");
    expect(result.description).toBe("精品咖啡體驗盒與雙週續訂");
    expect(result.lang).toBe("zh-Hant");
    expect(result.headings).toEqual(["精品咖啡體驗盒", "雙週續訂"]);
    expect(result.link_count).toBe(2);
    expect(result.internal_links).toEqual(["https://nordic-roast.example/box"]);
    expect(result.external_links).toEqual(["https://external.example/guide"]);
    expect(result.links[0]).toMatchObject({
      url: "https://nordic-roast.example/box",
      text: "體驗盒",
      internal: true,
    });
    expect(result.links[0]?.hash).toBeTruthy();
    expect(result.content_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("尊重 maxLinks 上限並可解析相對連結", async () => {
    const html = `<html><body>
      <a href="/a">A</a>
      <a href="b">B</a>
      <a href="https://other.example/c">C</a>
    </body></html>`;
    const result = await probeSite("https://nordic-roast.example/menu/box", {
      fetcher: async () => ({ status: 200, text: html }),
      maxLinks: 2,
    });
    expect(result.ok).toBe(true);
    expect(result.link_count).toBe(2);
    expect(result.links.map((link) => link.url)).toEqual([
      "https://nordic-roast.example/a",
      "https://nordic-roast.example/menu/b",
    ]);
  });

  it("非法 URL、HTTP 錯誤與 fetcher 例外皆回傳結構化錯誤而非崩潰", async () => {
    const invalid = await probeSite("not-a-url");
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("URL");

    const notFound = await probeSite("https://nordic-roast.example/missing", {
      fetcher: async () => ({ status: 404, text: "" }),
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.status).toBe(404);
    expect(notFound.error).toContain("404");

    const failed = await probeSite("https://nordic-roast.example/", {
      fetcher: async () => {
        throw new Error("network down");
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("network down");
  });

  it("支援 response.text 為字串形式與 non-http protocol 拒絕", async () => {
    const result = await probeSite("https://nordic-roast.example/", {
      fetcher: async () => ({ status: 200, text: "<title>OK</title><h1>Hi</h1>" }),
    });
    expect(result.ok).toBe(true);
    expect(result.title).toBe("OK");
    expect(result.headings).toEqual(["Hi"]);

    const ftp = await probeSite("ftp://nordic-roast.example/");
    expect(ftp.ok).toBe(false);
  });
});
