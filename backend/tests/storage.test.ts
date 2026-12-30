import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { initDatabase } from "../src/db/init.js";

before(() => {
  process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "manga-downloader-storage-"));
  initDatabase();
});

test("download filename keeps spaces in the author and title", async () => {
  const { resolveOutputPath } = await import("../src/storage/index.js");

  const { outputDir, zipPath } = resolveOutputPath({
    plugin: "test",
    title: "Space Title",
    author: "Jane Doe",
    volume: 1,
  });

  assert.equal(path.basename(outputDir), "[Jane Doe] Space Title 第01巻");
  assert.equal(path.basename(zipPath), "[Jane Doe] Space Title 第01巻.zip");
});

test("Kindle author roles and spaces can be removed independently", async () => {
  const { resolveOutputPath } = await import("../src/storage/index.js");
  const { db, schema } = await import("../src/db/index.js");
  const book = {
    plugin: "kindle",
    title: "回復術士のやり直し",
    author: "羽賀 ソウケン (著), 月夜 涙 (その他), しおこんぶ (その他)",
    volume: 1,
    tags: ["kindle"],
  };
  const original = `[${book.author}] 回復術士のやり直し 第01巻 - (kindle).zip`;
  assert.equal(path.basename(resolveOutputPath(book).zipPath), original);

  db.insert(schema.settings).values({ key: "download.removeKindleAuthorRoles", value: "true" }).run();
  assert.equal(
    path.basename(resolveOutputPath(book).zipPath),
    "[羽賀 ソウケン, 月夜 涙, しおこんぶ] 回復術士のやり直し 第01巻 - (kindle).zip",
  );
  assert.equal(
    path.basename(resolveOutputPath({ ...book, author: "作者 (別名)（原作）, 画家（作画）", title: "作品 (著)" }).zipPath),
    "[作者 (別名), 画家] 作品 (著) 第01巻 - (kindle).zip",
  );
  db.insert(schema.settings).values({ key: "download.removeKindleAuthorSpaces", value: "true" }).run();
  assert.equal(
    path.basename(resolveOutputPath(book).zipPath),
    "[羽賀ソウケン, 月夜涙, しおこんぶ] 回復術士のやり直し 第01巻 - (kindle).zip",
  );
  assert.equal(path.basename(resolveOutputPath({ ...book, plugin: "cmoa" }).zipPath), original);

  const { eq } = await import("drizzle-orm");
  db.update(schema.settings).set({ value: "false" }).where(eq(schema.settings.key, "download.removeKindleAuthorRoles")).run();
  assert.equal(
    path.basename(resolveOutputPath({ ...book, author: "羽賀　ソウケン (著), 月夜 涙 (その他)", title: "作品 例" }).zipPath),
    "[羽賀ソウケン (著), 月夜涙 (その他)] 作品 例 第01巻 - (kindle).zip",
  );
});
