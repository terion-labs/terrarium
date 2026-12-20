import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { resolveBase } from "../docs/.vitepress/base";

const base = resolveBase();
const root = resolve(import.meta.dir, "../docs/.vitepress/dist");
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith(base)) return new Response(null, { status: 404 });
    let file = resolve(root, path.slice(base.length) || "index.html");
    if (!file.startsWith(root + "/")) return new Response(null, { status: 404 });
    if (path.endsWith("/") && path !== base) file += "/index.html";
    else if (!file.split("/").at(-1)?.includes(".")) file += ".html";
    const asset = Bun.file(file);
    return await asset.exists() ? new Response(asset) : new Response(null, { status: 404 });
  }
});

const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: width === 390 ? "dark" : "light" });
    await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(new URL(base, server.url).href);
    const start = page.getByRole("link", { name: "Get Started", exact: true });
    const bounds = await start.boundingBox();
    assert(bounds && bounds.y + bounds.height <= 844, "Start action below the fold");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const contrast = () => start.evaluate(link => {
      const luminance = (rgb: string) => {
        const [r, g, b] = rgb.match(/\d+/g)!.map(channel => {
          const n = Number(channel) / 255;
          return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const style = getComputedStyle(link);
      const a = luminance(style.backgroundColor), b = luminance(style.color);
      return (Math.max(a,b) + 0.05) / (Math.min(a,b) + 0.05);
    });
    assert(await contrast() >= 4.5);
    await start.hover();
    await start.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    assert(await contrast() >= 4.5);
    await start.click();
    await page.locator("main ol a").filter({ hasText: "Install Terrarium" }).click();
    await page.locator("main .warning").waitFor();
    await page.reload();
    await page.locator("main .warning").waitFor();
    assert(await page.evaluate(() => document.querySelector("main .warning")!.getBoundingClientRect().top < document.querySelector("main pre")!.getBoundingClientRect().top));
    await page.goto(new URL(base + "operations/backups-and-restore", server.url).href);
    const blocks = await page.locator("main pre").allTextContents();
    assert(!blocks[0].includes("restore") && blocks[1].includes("--as-new"));
    assert.deepEqual(errors, []);
    console.log("Navigation, contrast, recovery order and reload passed at", width);
    await page.close();
  }
} finally {
  await browser.close();
  server.stop(true);
}
