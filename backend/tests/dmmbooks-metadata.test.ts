import assert from "node:assert/strict";
import { test } from "node:test";
import { createDmmBooksPlugin } from "../src/plugins/dmmbooks/index.js";

const book = (n: number, path = "book" + n) => ({
  content_id: "book" + n, volume_number: n, image_urls: {},
  product_path: "/product/123/" + path + "/",
});

for (const [slug, expected, pages] of [
  ["book1", "book1", [[book(1), book(2, "latest")]]],
  ["latest", "book2", [[book(1)], [book(2, "latest"), book(3)]]],
  ["latest", "book3", [[book(3), book(1)]]],
] as const) {
  test(`DMM resolves ${slug} to ${expected} and requests PC metadata`, async t => {
    const plugin = createDmmBooksPlugin();
    const parsed = plugin.urlParser.parse(`https://book.dmm.com/product/123/${slug}/?ref=test`);
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      calls.push(pathname);
      assert.equal(searchParams.get("series_id"), "123");
      if (pathname.endsWith("/contents_book/")) {
        return Response.json({
          pager: { total_count: pages.length === 2 ? 103 : 2 },
          volume_books: pages[Number(searchParams.get("page")) - 1],
        });
      }
      assert.ok(pathname.endsWith("/product_volume/"));
      assert.equal(searchParams.get("device_type"), "pc");
      assert.equal(searchParams.get("content_id"), expected);
      return Response.json({
        series: { title: "Series", contents: { volumes: { total_count: 2 } } },
        volumes: { title: "Title", author: [], genre: [], image_urls: {} },
      });
    });
    const info = await plugin.metadata!.getTitleInfo(parsed.titleId);
    assert.equal(info.titleId, "123:" + expected);
    assert.equal(info.volumes.length, pages.flat().length);
    assert.equal(calls.length, pages.length + 1);
  });
}

test("DMM latest fails clearly if no volume is available", async t => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ pager: { total_count: 0 }, volume_books: [] }));
  await assert.rejects(createDmmBooksPlugin().metadata!.getTitleInfo("123:latest"), /最新巻/);
});
