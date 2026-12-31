import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer";
import sharp from "sharp";
import { KindleCapture } from "../src/plugins/kindle/capture.js";

test("Kindle crops only confirmed, fully black padding", async (t) => {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<body style="margin:0"><div class="kg-full-page-img"><img></div></body>');

  async function heights(edges: number[][], enabled = true) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kindle-test-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const capture = new KindleCapture(dir, enabled);
    for (const [i, [top, bottom, width = 80, height = 120, mark = -1]] of edges.entries()) {
      await page.evaluate(async (top, bottom, width, height, mark) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d")!;
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = "white";
        ctx.fillRect(0, top, width, height - top - bottom);
        ctx.fillRect(0, mark, 1, 1);
        const img = document.querySelector("img")!;
        const blob = await (await fetch(canvas.toDataURL())).blob();
        img.src = URL.createObjectURL(blob);
        await img.decode();
      }, top, bottom, width, height, mark);
      await capture.add(page, i + 1);
    }
    const files = await fs.readdir(dir);
    assert.equal(files.some(name => name.endsWith(".jpg")), !enabled);
    for await (const number of capture.finish()) assert.ok(number > 0);
    await capture.cleanup();
    const output = (await fs.readdir(dir)).sort();
    assert.equal(output.length, edges.length);
    return Promise.all(output.map(async name => (await sharp(path.join(dir, name)).metadata()).height));
  }

  const band = [6, 6];
  assert.deepEqual(await heights([band, band, band, [22, 6], [5, 6], [6, 6, 90]]),
    [110, 110, 110, 110, 110, 110]);
  assert.deepEqual(await heights([band, band, band, [0, 6]]), [120, 120, 120, 120]);
  assert.deepEqual(await heights([band, [6, 6, 80, 120, 3]]), [114, 114]);
  assert.deepEqual(await heights([band, [6, 6, 80, 117]]), [108, 105]);
  assert.deepEqual(await heights([band, [6, 6, 80, 117]], false), [120, 117]);
  assert.deepEqual(await heights([[60, 60], [60, 60], [60, 60]]), [120, 120, 120]);
});
