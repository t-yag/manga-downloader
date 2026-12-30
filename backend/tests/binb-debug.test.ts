import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import sharp from 'sharp';
import { BinbEngine } from '../src/plugins/binb/engine.js';

test('debug capture preserves source bytes, fractional coordinates and missing slots outside the ZIP folder', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'binb-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'pages');
  await fs.mkdir(outputDir);
  const debug = path.join(root, 'debug');
  const engine = new BinbEngine(debug);
  const image = sharp({ create: { width: 32, height: 64, channels: 3, background: 'red' } });
  const first = await image.png().toBuffer();
  const last = await image.jpeg().toBuffer();
  const images = [0, 28.5, 57.25].map((top, i) => ({
    src: 'blob:private-' + i,
    getBoundingClientRect: () => ({ top: 10 + top, left: 21, width: 16, height: 32 }),
  }));
  const container = {
    id: 'content-p0',
    getBoundingClientRect: () => ({ top: 10, left: 20 }),
    querySelectorAll: () => [...images].reverse(),
  };
  const context = {
    window: { innerWidth: 800 },
    document: { querySelectorAll: () => [container] },
    BBAppMovePage: () => {},
  };
  Object.assign(engine, {
    totalPages: 1,
    page: { evaluate: (script: string) => runInNewContext(script, context) },
    blobBuffers: new Map([[images[0].src, first], [images[2].src, last]]),
  });
  // Exercise the actual timeout path without waiting ten seconds.
  const wait = engine['waitForBlobs'].bind(engine);
  Object.assign(engine, {
    waitForBlobs: (urls: string[]) => wait(urls, 0),
  });
  const job = { jobId: 42, titleId: '12', volume: 1, outputDir, readerUrl: '', contentKey: '' };
  await assert.rejects(async () => {
    for await (const _ of engine.download(job)) { /* drain */ }
  }, /Missing strip 2 on page 1/);
  assert.deepEqual(await fs.readdir(outputDir), []);
  const [run] = await fs.readdir(debug);
  const page = path.join(debug, run, 'page_001');
  const json = await fs.readFile(path.join(page, 'layout.json'), 'utf8');
  assert.ok(!json.includes('blob:'));
  const layout = JSON.parse(json);
  assert.equal(layout.strips[0].left, 1);
  assert.equal(layout.strips[0].contentId, 'content-p0');
  assert.equal(layout.strips[1].file, null);
  assert.equal(layout.strips[2].top, 57.25);
  assert.equal(layout.strips[2].sourceHeight, 64);
  assert.deepEqual(await fs.readFile(path.join(page, 'strip_01.png')), first);
  assert.deepEqual(await fs.readFile(path.join(page, 'strip_03.jpeg')), last);
});

for (const { name, width, cssWidth, heights, tops, expected } of [
  {
    name: 'fractional viewer coordinates from BookLive',
    width: 1442, cssWidth: 801.109375, heights: [688, 688, 682],
    tops: [0, 379.98437881469727, 759.9843482971191], expected: [0, 684, 1368],
  },
  {
    name: 'four strips with different overlaps and a nonzero page margin',
    width: 64, cssWidth: 32, heights: [32, 32, 32, 28],
    tops: [5, 20.1, 33.49, 47], expected: [0, 30, 57, 84],
  },
  {
    name: 'same page height but a shifted middle strip',
    width: 64, cssWidth: 32, heights: [100, 100, 100],
    tops: [0, 47, 93.5], expected: [0, 94, 187],
  },
]) {
  test('places strips using ' + name, async t => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'binb-layout-'));
    t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
    const engine = new BinbEngine();
    const strips = tops.map((top, i) => ({
      url: 'blob:' + i, top, left: 10, width: cssWidth, height: heights[i] * cssWidth / width,
    }));
    const buffers = await Promise.all(heights.map((height, i) =>
      sharp({ create: { width, height, channels: 3, background: i % 2 ? 'black' : 'white' } })
        .png().toBuffer()
    ));
    Object.assign(engine, {
      totalPages: 1,
      navigateAndGetStrips: async () => strips,
      blobBuffers: new Map(strips.map((s, i) => [s.url, buffers[i]])),
    });
    const job = { jobId: 1, titleId: '1', volume: 1, outputDir, readerUrl: '', contentKey: '' };
    for await (const _ of engine.download(job)) { /* drain */ }
    const { data, info } = await sharp(path.join(outputDir, 'page_001.jpg'))
      .greyscale().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, width);
    assert.equal(info.height, expected.at(-1)! + heights.at(-1)!);
    const transitions = [0];
    for (let y = 1; y < info.height; y++) {
      if ((data[y * width] > 127) !== (data[(y - 1) * width] > 127)) transitions.push(y);
    }
    assert.deepEqual(transitions, expected);
  });
}
