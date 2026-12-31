import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CookieData } from "../src/plugins/base.js";
// The browser module loads settings and opens SQLite at import time.
const dbDir = await mkdtemp(join(tmpdir(), "bl-status-"));
process.env.DB_DIR = dbDir;
const { initDatabase } = await import("../src/db/init.js");
initDatabase();
const { createBookLivePlugin } = await import("../src/plugins/booklive/index.js");
const { BinbEngine } = await import("../src/plugins/binb/engine.js");
test.after(() => rm(dbDir, { recursive: true, force: true }));

const member = '<a id="top_button_4">ようこそ</a><a href="/my/book-shelf">本棚</a>';
const sid = { name: "PHPSESSID", domain: ".booklive.jp", path: "/", value: "old", expires: -1 };
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "bl-refresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "cookies.json");
  await writeFile(file, JSON.stringify([sid, { ...sid, name: "BL_ATL" }]));
  const plugin = createBookLivePlugin();
  const auth = plugin.auth!;
  assert.ok(await auth.loadSession(file));
  return { plugin, auth, file, read: async (): Promise<CookieData[]> => JSON.parse(await readFile(file, "utf8")) };
}

test("member and product requests rotate cookies, respecting deletion and domain", async t => {
  const { plugin, auth, read } = await setup(t);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("cookie")!);
    const top = url.endsWith("/my/top");
    const res = new Response(top ? member : "<script>var isLogin = true;</script>");
    res.headers.append("set-cookie", "PHPSESSID=" + (top ? "mid==" : "new") + "; Path=/; HttpOnly");
    res.headers.append("set-cookie", "BL_ATL=; Max-Age=0; Path=/");
    res.headers.append("set-cookie", "other=x; Domain=example.org; Path=/");
    return res;
  });
  await plugin.availabilityChecker!.checkAvailability("1", [], auth.getSession());
  assert.equal(sent[1], "PHPSESSID=mid==");
  assert.deepEqual((await read()).map(c => c.value), ["new"]);
});

test("login redirects cannot overwrite saved credentials", async t => {
  const { auth, read } = await setup(t);
  t.mock.method(globalThis, "fetch", async () => new Response("", {
    status: 302, headers: { location: "/login", "set-cookie": "PHPSESSID=guest; Path=/" },
  }));
  assert.equal(await auth.validateSession(), false);
  assert.deepEqual((await read())[0], sid);
});

test("a completed reader saves browser cookies before closing", async t => {
  const { plugin, auth, read } = await setup(t);
  t.mock.method(BinbEngine.prototype, "init", async function (this: any) {
    this.browser = { cookies: async () => [{ ...sid, value: "reader" }, { ...sid, domain: "elsewhere.org" }], close: async () => {} };
  });
  t.mock.method(BinbEngine.prototype, "download", async function* () { return { totalPages: 1 }; });
  await plugin.downloader!.download({} as any, auth.getSession()).next();
  assert.equal((await read())[0].value, "reader");
  assert.equal((await read()).length, 2);
});

test("refresh does not overwrite a newer login", async t => {
  const { auth, file, read } = await setup(t);
  t.mock.method(globalThis, "fetch", async () => {
    await writeFile(file, JSON.stringify([{ ...sid, value: "relogin" }]));
    return new Response(member, { headers: { "set-cookie": "PHPSESSID=stale; Path=/" } });
  });
  await auth.validateSession();
  assert.equal((await read())[0].value, "relogin");
});

test("an unrecognized page does not imply logout", async t => {
  const { auth } = await setup(t);
  t.mock.method(globalThis, "fetch", async () => new Response("maintenance"));
  await assert.rejects(auth.validateSession(), /確認/);
});

test("accounts distinguish saved BookLive cookies from a verified login", async t => {
  const { file, read } = await setup(t);

  const { accountRoutes } = await import("../src/api/routes/accounts.js");
  const { registry } = await import("../src/plugins/registry.js");
  const { db, schema } = await import("../src/db/index.js");
  registry.register(createBookLivePlugin());
  const { id } = db.insert(schema.accounts).values({
    pluginId: "booklive", label: "test", credentials: "{}", cookiePath: file,
  }).returning().get();
  const app = (await import("fastify")).default();
  await accountRoutes(app);
  t.after(() => app.close());
  let page = member;
  t.mock.method(globalThis, "fetch", async () => new Response(page, {
    headers: { "set-cookie": "PHPSESSID=updated; Path=/" },
  }));
  const url = "/api/accounts/" + id;
  const imported = await app.inject({ method: "POST", url: url + "/import-cookies", payload: {
    cookies: [{ name: "BL_TK", value: "test", expires: Date.now() / 1000 + 86400 }],
  } });
  assert.equal(imported.json().valid, true);
  assert.equal((await read())[1].value, "updated");
  const status = (await app.inject("/api/accounts")).json()[0].session;
  assert.deepEqual(status, { hasCookies: true, cookieCount: 2, expiresAt: null });
  const check = async () => (await app.inject({ method: "POST", url: url + "/validate" })).json();
  assert.equal((await check()).valid, true);
  page = "maintenance";
  assert.ok((await check()).error);
  page = '<a id="top_button_4" href="/login">ログイン</a>';
  assert.deepEqual(await check(), { valid: false });
});

test("a late response cannot restore a cleared session", async t => {
  const { auth, file, read } = await setup(t);
  t.mock.method(globalThis, "fetch", async () => {
    await rm(file);
    return new Response(member, { headers: { "set-cookie": "PHPSESSID=late; Path=/" } });
  });
  await auth.validateSession();
  await assert.rejects(read(), { code: "ENOENT" });
});

test("HTTP 401 signals logout and never persists guest cookies", async t => {
  const { auth, read } = await setup(t);
  t.mock.method(globalThis, "fetch", async () => new Response("", {
    status: 401, headers: { "set-cookie": "PHPSESSID=guest; Path=/" },
  }));
  assert.equal(await auth.validateSession(), false);
  assert.deepEqual((await read())[0], sid);
});

test("only unexpired cookies matching the request path reach the product page", async t => {
  const { plugin, auth, read } = await setup(t);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("cookie")!);
    if (!url.endsWith("/my/top")) return new Response("<script>var isLogin = true;</script>");
    const res = new Response(member);
    res.headers.append("set-cookie", "profile=abc; Path=/my");
    res.headers.append("set-cookie", "BL_ATL=x; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    res.headers.append("set-cookie", "BL_TK=renewed; Path=/; Max-Age=600");
    return res;
  });
  await plugin.availabilityChecker!.checkAvailability("1", [], auth.getSession());
  assert.equal(sent[1], "PHPSESSID=old; BL_TK=renewed");
  assert.ok((await read()).find(c => c.name === "BL_TK")!.expires! > Date.now() / 1000);
});
