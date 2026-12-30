import assert from "node:assert/strict";
import { test } from "node:test";
import { createBookLivePlugin, refreshBookLiveVolume } from "../src/plugins/booklive/index.js";

const checker = createBookLivePlugin().availabilityChecker!;
const cart = '<div class="item"><div class="button_area"><a class="cart_action" data-vol="001"></a></div></div>';
const session = { cookies: [{ name: "BL_TK", value: "test", domain: ".booklive.jp" }] };
function pageResponse(html: string) {
  return async (url: string) => new Response(url.endsWith("/my/top")
    ? '<a id="top_button_4" href="/my/top">ようこそ</a><a href="/my/book-shelf">本棚</a>'
    : html);
}
const volumes = [{ volume: 1 }, { volume: 2 }];

for (const [name, flag, message] of [
  ["guest", "var isLogin = false;", /再ログイン/],
  ["missing login state", "", /確認できません/],
] as const) {
  test(`BookLive rejects ${name} before interpreting cart buttons`, async (t) => {
    t.mock.method(globalThis, "fetch", pageResponse(`<script>${flag}</script>${cart}`));
    await assert.rejects(checker.checkAvailability("1", volumes, session), message);
  });
}

test("BookLive distinguishes a confirmed cart button from a missing volume", async (t) => {
  t.mock.method(globalThis, "fetch", pageResponse(`<script>var isLogin = true;</script>${cart}`));
  const results = await checker.checkAvailability("1", volumes, session);
  assert.deepEqual(results.map((volume) => volume.reason), ["not_purchased", "unknown"]);
});

function titlePage(button: string) {
  return pageResponse(`<script>var isLogin = true;</script>
    <div class="item"><div class="button_area">${button}</div></div>`);
}

for (const [name, attrs] of [
  ["current button", 'href="javascript:return false;" data-title="2554821" data-vol="001"'],
  ["legacy link", 'href="/purchase/product/title_id/2554821/vol_no/1/"'],
]) {
  test(`BookLive resolves free edition from ${name}`, async (t) => {
    t.mock.method(globalThis, "fetch", titlePage(`<a class="free_reading" ${attrs}></a>`));
    const [result] = await checker.checkAvailability("1023182", volumes, session);
    assert.equal(result.reason, "free");
    assert.equal(result.overrideContentKey, "2554821_001");
    assert.equal(result.overrideReaderUrl, "https://booklive.jp/bviewer/?cid=2554821_001");
  });
}

test("BookLive refresh replaces stale free metadata before download", async (t) => {
  t.mock.method(globalThis, "fetch", titlePage('<a class="free_reading" data-title="2554821" data-vol="1"></a>'));
  const result = await refreshBookLiveVolume(checker, "1023182", 1, session,
    { contentKey: "2421710_001", readerUrl: "old", detailUrl: "detail" });
  assert.deepEqual(result.metadata, {
    contentKey: "2554821_001", readerUrl: "https://booklive.jp/bviewer/?cid=2554821_001", detailUrl: "detail",
  });
  assert.equal(result.reason, "free");
});

test("BookLive refresh stops when free access ended", async (t) => {
  t.mock.method(globalThis, "fetch", titlePage('<a class="cart_action" data-vol="001"></a>'));
  await assert.rejects(refreshBookLiveVolume(checker, "1023182", 1, session, {}), /無料公開/);
});

test("BookLive refresh restores the regular edition after purchase", async (t) => {
  t.mock.method(globalThis, "fetch", titlePage(
    '<a class="bl-bviewer read_action" data-title="1023182" data-vol="001">読む</a>',
  ));
  const result = await refreshBookLiveVolume(checker, "1023182", 1, session, { contentKey: "2421710_001" });
  assert.equal(result.reason, "purchased");
  assert.equal(result.metadata.contentKey, "1023182_001");
});
