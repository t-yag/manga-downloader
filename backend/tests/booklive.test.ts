import assert from "node:assert/strict";
import { test } from "node:test";
import { createBookLivePlugin } from "../src/plugins/booklive/index.js";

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
