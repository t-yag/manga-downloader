import assert from "node:assert/strict";
import { test } from "node:test";
import { createBookLivePlugin } from "../src/plugins/booklive/index.js";

const checker = createBookLivePlugin().availabilityChecker!;
const cart = '<div class="item"><div class="button_area"><a class="cart_action" data-vol="001"></a></div></div>';
const volumes = [{ volume: 1 }, { volume: 2 }];

for (const [name, flag, message] of [
  ["guest", "var isLogin = false;", /再ログイン/],
  ["missing login state", "", /確認できません/],
] as const) {
  test(`BookLive rejects ${name} before interpreting cart buttons`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(`<script>${flag}</script>${cart}`));
    await assert.rejects(checker.checkAvailability("1", volumes, null), message);
  });
}

test("BookLive distinguishes a confirmed cart button from a missing volume", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(`<script>var isLogin = true;</script>${cart}`));
  const results = await checker.checkAvailability("1", volumes, null);
  assert.deepEqual(results.map((volume) => volume.reason), ["not_purchased", "unknown"]);
});
