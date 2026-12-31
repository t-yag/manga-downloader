import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { startKindleDebug } from "../src/plugins/kindle/debug.js";

test("Kindle debug distinguishes transparent padding from opaque black rows", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kindle-debug-"));
  const old = process.env.KINDLE_DEBUG_PAGES;
  t.after(async () => {
    if (old === undefined) delete process.env.KINDLE_DEBUG_PAGES;
    else process.env.KINDLE_DEBUG_PAGES = old;
    await fs.rm(dir, { recursive: true, force: true });
  });
  delete process.env.KINDLE_DEBUG_PAGES;
  assert.equal(await startKindleDebug(1, dir), undefined);
  assert.deepEqual(await fs.readdir(dir), []);

  process.env.KINDLE_DEBUG_PAGES = "1";
  const save = await startKindleDebug(1, dir);
  assert.ok(save);
  const pixels = Buffer.alloc(32 * 32 * 4, 255);
  pixels.fill(0, 0, 8 * 32 * 4);
  for (let i = 24 * 32 * 4; i < pixels.length; i += 4) pixels.fill(0, i, i + 3);
  const png = await sharp(pixels, { raw: { width: 32, height: 32, channels: 4 } }).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  await save(6, png, jpeg, {});
  await save(7, png, jpeg, {});
  const job = path.join(dir, (await fs.readdir(dir))[0]);
  const folder = path.join(job, "page_006");
  const layout = JSON.parse(await fs.readFile(path.join(folder, "layout.json"), "utf8"));
  assert.deepEqual(layout.before.transparent, { top: 8, bottom: 0 });
  assert.deepEqual(layout.before.black, { top: 0, bottom: 8 });
  assert.deepEqual(layout.after.black, { top: 8, bottom: 8 });
  assert.deepEqual(await fs.readFile(path.join(folder, "output.jpg")), jpeg);
  assert.deepEqual(await fs.readdir(path.join(job, "page_007")), ["layout.json"]);
});
