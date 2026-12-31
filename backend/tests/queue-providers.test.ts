import Fastify from "fastify";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DownloadJob, Plugin } from "../src/plugins/base.js";

const dir = await mkdtemp(join(tmpdir(), "queue-providers-"));
process.env.DB_DIR = dir;
const { logger } = await import("../src/logger.js");
logger.level = "silent";
const { initDatabase } = await import("../src/db/init.js");
initDatabase();
const { db, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/queue/queue.js");
const { Worker } = await import("../src/queue/worker.js");
const { registry } = await import("../src/plugins/registry.js");

const started: number[] = [];
const finish = new Map<number, () => void>();
for (const id of ["kindle", "booklive", "cmoa"]) {
  registry.register({
    manifest: { id },
    downloader: {
      async *download({ jobId, titleId, outputDir }: DownloadJob) {
        started.push(jobId);
        await new Promise<void>(resolve => finish.set(jobId, resolve));
        if (titleId.startsWith("success-")) {
          await mkdir(outputDir, { recursive: true });
          await writeFile(join(outputDir, "page_001.jpg"), titleId);
          return { totalPages: 1, totalTime: 0, filePath: outputDir, fileSize: titleId.length };
        }
        yield { phase: "error", progress: 0, message: "fixture" };
      },
    },
  } as Plugin);
}

after(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  db.delete(schema.jobs).run();
  db.delete(schema.library).run();
  db.delete(schema.settings).run();
  db.insert(schema.settings).values({ key: "download.basePath", value: JSON.stringify(dir) }).run();
  started.length = 0;
  finish.clear();
});

async function add(pluginId: string, title: string, priority = 0, metadata?: string) {
  const library = db.insert(schema.library).values({ pluginId, titleId: title, title }).returning().get();
  const volume = db.insert(schema.volumes).values({
    libraryId: library.id, volumeNum: 1, status: "available", metadata,
  }).returning().get();
  return jobQueue.enqueue({ pluginId, volumeId: volume.id, priority });
}

function job(id: number) {
  return db.select().from(schema.jobs).all().find(row => row.id === id)!;
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for job state");
}

const worker = new Worker();
async function poll() {
  worker.start();
  await setImmediate();
  worker.stop();
}

test("runs one job per provider without waiting for other providers to finish", async () => {
  const second = await add("kindle", "A", 1);
  const first = await add("kindle", "B");
  const third = await add("kindle", "C", 1);
  const book = await add("booklive", "D", 2);
  await poll();
  assert.deepEqual(started, [first, book]);
  assert.equal(job(second).status, "pending");
  assert.equal(job(third).status, "pending");
  await poll();
  assert.equal(started.length, 2);
  assert.ok(await worker.cancelRunningJob(first));
  finish.get(first)!();
  await waitFor(() => job(first).status !== "running");
  assert.equal(job(first).status, "cancelled");
  assert.equal(job(book).status, "running");
  await poll();
  assert.deepEqual(started, [first, book, second]);
  finish.get(second)!();
  finish.get(book)!();
  await setImmediate();
});

test("a shared destination waits without consuming a retry", async () => {
  const first = await add("kindle", "same");
  const other = await add("booklive", "same");
  const third = await add("cmoa", "different");
  await poll();
  assert.deepEqual(started, [first, third]);
  await poll();
  assert.equal(job(other).status, "pending");
  assert.equal(job(other).retryCount, 0);
  finish.get(first)!();
  finish.get(third)!();
  await setImmediate();
  await poll();
  assert.equal(started.at(-1), other);
  finish.get(other)!();
  await setImmediate();
});

test("a preparation error does not strand a provider or stop the other provider", async () => {
  const broken = await add("kindle", "broken", 0, "{");
  const next = await add("kindle", "next");
  const book = await add("booklive", "book");
  await poll();
  assert.equal(job(broken).status, "error");
  assert.deepEqual(started, [book]);
  await poll();
  assert.deepEqual(started, [book, next]);
  finish.get(next)!();
  finish.get(book)!();
  await setImmediate();
});

test("an explicit overall concurrency cap still limits active providers", async () => {
  db.insert(schema.settings).values({ key: "download.concurrency", value: "2" }).run();
  const a = await add("kindle", "A");
  const b = await add("booklive", "B");
  const c = await add("cmoa", "C");
  await poll();
  await poll();
  await poll();
  assert.deepEqual(started, [a, b]);
  assert.equal(job(c).status, "pending");
  finish.get(a)!();
  finish.get(b)!();
  await setImmediate();
});

test("parallel downloads produce separate ZIP files and drain the queue together", async () => {
  const a = await add("kindle", "success-A");
  const b = await add("booklive", "success-B");
  await poll();
  assert.deepEqual(started, [a, b]);
  finish.get(b)!();
  await waitFor(() => job(b).status === "done");
  assert.equal(job(a).status, "running");
  assert.equal(jobQueue.hasActiveJobs(), true);
  finish.get(a)!();
  const volumes = () => db.select().from(schema.volumes).all();
  await waitFor(() => volumes().every(v => !!v.filePath));
  assert.equal(jobQueue.hasActiveJobs(), false);
  const files = volumes().map(v => v.filePath!);
  assert.equal(new Set(files).size, 2);
  for (const file of files) {
    const archive = await readFile(file);
    assert.equal(archive.subarray(0, 2).toString(), "PK");
    assert.ok(archive.includes(file.includes("success-A") ? "success-A" : "success-B"));
  }
});

test("parallel downloads default to on and can be switched off and back on mid-queue", async t => {
  const app = Fastify();
  const { settingsRoutes } = await import("../src/api/routes/settings.js");
  await settingsRoutes(app);
  t.after(() => app.close());
  const url = "/api/settings";
  const key = "download.parallelProviders";
  const settings = async () => (await app.inject(url)).json();
  const save = async (payload: Record<string, unknown>) => {
    assert.equal((await app.inject({ method: "PUT", url, payload })).statusCode, 200);
  };

  assert.equal((await settings())[key], true);
  await save({ "download.concurrency": 2 });
  const first = await add("kindle", "A");
  const second = await add("booklive", "B");
  const third = await add("cmoa", "C");
  const fourth = await add("kindle", "D");
  await poll();
  assert.deepEqual(started, [first, second]);

  await save({ [key]: false });
  assert.equal((await settings())[key], false);
  await poll();
  assert.equal(job(first).status, "running");
  assert.equal(job(second).status, "running");
  finish.get(first)!();
  await setImmediate();
  await poll();
  assert.deepEqual(started, [first, second]);
  finish.get(second)!();
  await setImmediate();
  await poll();
  assert.deepEqual(started, [first, second, third]);

  await save({ [key]: true });
  assert.equal((await settings())["download.concurrency"], 2);
  await poll();
  assert.deepEqual(started, [first, second, third, fourth]);
  finish.get(third)!();
  finish.get(fourth)!();
  await setImmediate();
});

test("startup releases an interrupted provider without restarting completed or cancelled jobs", async () => {
  const interrupted = await add("kindle", "interrupted");
  const waiting = await add("kindle", "waiting");
  const cancelled = await add("kindle", "cancelled");
  await jobQueue.cancel(cancelled);
  jobQueue.dequeueReady(1);
  await jobQueue.updateProgress(interrupted, 0.93);
  assert.equal(jobQueue.recoverInterrupted(), 1);
  assert.equal(jobQueue.recoverInterrupted(), 0);
  assert.equal(job(interrupted).status, "error");
  assert.ok(job(interrupted).finishedAt);
  assert.match(job(interrupted).error!, /中断/);
  const volume = db.select().from(schema.volumes).all().find(v => v.id === job(interrupted).volumeId);
  assert.equal(volume?.status, "error");
  assert.equal(job(cancelled).status, "cancelled");
  assert.deepEqual(jobQueue.dequeueReady(1).map(j => j.id), [waiting]);
});

test("queue filters before pagination and drops completed and cancelled rows beyond the first 30", async t => {
  const { jobRoutes } = await import("../src/api/routes/jobs.js");
  const app = Fastify();
  await jobRoutes(app);
  t.after(() => app.close());
  const running = await add("kindle", "36");
  const pending = await add("kindle", "37");
  jobQueue.dequeueReady(1);
  await jobQueue.updateProgress(running, 0.93);
  for (let i = 0; i < 30; i++) await jobQueue.complete(await add("booklive", String(i)));
  const list = async (filter: string, limit = 30) =>
    (await app.inject(`/api/jobs?filter=${filter}&limit=${limit}`)).json();
  const first = await list("all");
  assert.equal(first.hasMore, true);
  assert.equal(first.activeCount, 2);
  assert.equal(first.pendingCount, 1);
  assert.equal(first.items.length, 30);
  assert.equal((await list("active")).items.length, 2);
  await jobQueue.complete(running, job(running).volumeId);
  await jobQueue.cancel(pending);
  const refreshed = await list("all", 60);
  assert.equal(refreshed.items.length, 32);
  assert.equal(refreshed.hasMore, false);
  assert.equal(refreshed.activeCount, 0);
  assert.deepEqual((await list("active")).items, []);
  assert.equal((await list("error")).items[0].id, pending);
  assert.equal((await list("done", 60)).items.length, 31);
  assert.ok(Array.isArray((await app.inject("/api/jobs")).json()));
});
