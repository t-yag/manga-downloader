import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import puppeteer from "puppeteer";
import extra from "puppeteer-extra";
import { initDatabase } from "../src/db/init.js";

test("DMM credential login waits for six digits and validates the resulting session", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dmm-login-"));
  process.env.DB_DIR = dir;
  initDatabase();
  const { accountRoutes } = await import("../src/api/routes/accounts.js");
  const { createDmmBooksPlugin } = await import("../src/plugins/dmmbooks/index.js");
  const { registry } = await import("../src/plugins/registry.js");
  const { db, schema } = await import("../src/db/index.js");
  registry.register(createDmmBooksPlugin());
  const cookiePath = path.join(dir, "cookies", "dmm.json");
  const { id } = db.insert(schema.accounts).values({
    pluginId: "dmmbooks", label: "DMM test", cookiePath,
    credentials: JSON.stringify({ email: "test@example.invalid", password: "fixture" }),
  }).returning().get();

  let requireCode = true;
  let valid = false;
  const submitted: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ is_login: valid }));
  t.mock.method(extra, "launch", async () => {
    const browser = await puppeteer.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    t.mock.method(browser, "newPage", async () => page);
    await page.setRequestInterception(true);
    page.on("request", async request => {
      const url = new URL(request.url());
      let body = "";
      if (url.pathname === "/service/login/password") {
        body = '<form action="/verify"><input name="login_id"><input name="password" type="password"><button type="submit">Login</button></form>';
      } else if (url.pathname === "/verify" && requireCode) {
        body = '<form action="/finish" method="post">ワンタイムパスワード<input autocomplete="one-time-code" name="code"><button type="button">再送</button><button type="submit">認証する</button></form>';
      } else if (url.pathname === "/finish" || url.pathname === "/verify") {
        if (request.postData()) submitted.push(request.postData()!);
        body = '<script>document.cookie="login_session_id=test; Domain=.dmm.com; Path=/"</script>';
      }
      await request.respond({ contentType: "text/html; charset=utf-8", body });
    });
    return browser;
  });
  const app = Fastify();
  await accountRoutes(app);
  t.after(() => app.close());
  const url = `/api/accounts/${id}/login`;
  const start = () => app.inject({ method: "POST", url, payload: {} });
  const submit = (challengeId: string, code: string | null) =>
    app.inject({ method: "POST", url: url + "/email-code", payload: { challengeId, code } });

  const initial = await start();
  assert.equal(initial.statusCode, 200, initial.body);
  const { challengeId, pluginId } = initial.json();
  assert.equal(pluginId, "dmmbooks");
  assert.equal((await start()).statusCode, 409);
  assert.equal((await submit("stale", "012345")).statusCode, 409);
  for (const code of ["12345", "1234567", "a12345"]) {
    assert.equal((await submit(challengeId, code)).statusCode, 400);
  }
  assert.equal((await submit(challengeId, null)).json().success, false);
  assert.deepEqual(submitted, []);
  const wrong = (await start()).json();
  assert.equal((await submit(wrong.challengeId, "111111")).statusCode, 401);
  await assert.rejects(readFile(cookiePath), { code: "ENOENT" });

  valid = true;
  const next = (await start()).json();
  assert.equal((await submit(next.challengeId, "012345")).json().success, true);
  assert.deepEqual(submitted, ["code=111111", "code=012345"]);
  assert.equal((await submit(next.challengeId, "012345")).statusCode, 409);
  assert.equal(JSON.parse(await readFile(cookiePath, "utf8"))[0].name, "login_session_id");
  requireCode = false;
  assert.equal((await start()).json().success, true);
});
