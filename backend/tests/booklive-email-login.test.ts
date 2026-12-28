import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { initDatabase } from "../src/db/init.js";

test("BookLive login waits for the matching email challenge before saving cookies", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "booklive-email-login-"));
  process.env.DB_DIR = dir;
  initDatabase();

  const { accountRoutes } = await import("../src/api/routes/accounts.js");
  const { BookLiveAuth } = await import("../src/plugins/booklive/auth.js");
  const { createBookLivePlugin } = await import("../src/plugins/booklive/index.js");
  const { registry } = await import("../src/plugins/registry.js");
  const { db, schema } = await import("../src/db/index.js");
  registry.register(createBookLivePlugin());

  const cookiePath = path.join(dir, "cookies", "booklive.json");
  const { id } = db.insert(schema.accounts).values({
    pluginId: "booklive",
    label: "BookLive test",
    credentials: JSON.stringify({ email: "test@example.invalid", password: "fixture" }),
    cookiePath,
  }).returning().get();

  const login = t.mock.method(BookLiveAuth.prototype, "login", async function (
    _credentials: Record<string, string>,
    requestCode: () => Promise<string | null>,
  ) {
    const code = await requestCode();
    return code === "0aB345" || code === "012345";
  });
  const saved = t.mock.method(BookLiveAuth.prototype, "saveSession", async (_cookiePath: string) => {});
  const app = Fastify();
  await accountRoutes(app);
  t.after(() => app.close());

  const url = `/api/accounts/${id}/login`;
  const start = () => app.inject({ method: "POST", url, payload: {} });
  const submit = (challengeId: string, code: string | null) =>
    app.inject({ method: "POST", url: `${url}/email-code`, payload: { challengeId, code } });

  const initial = await start();
  assert.equal(initial.statusCode, 200);
  const { challengeId } = initial.json();
  assert.equal(typeof challengeId, "string");
  assert.equal(saved.mock.callCount(), 0);
  assert.equal((await start()).statusCode, 409);
  assert.equal((await submit("another-challenge", "012345")).statusCode, 409);
  assert.equal((await submit(challengeId, "0a#345")).statusCode, 400);
  assert.equal((await submit(challengeId, "0aB345")).json().success, true);
  assert.equal(login.mock.callCount(), 1);
  assert.equal(saved.mock.calls[0].arguments[0], cookiePath);
  assert.equal((await submit(challengeId, "0aB345")).statusCode, 409);

  const second = (await start()).json();
  assert.equal((await submit(second.challengeId, "012345")).json().success, true);
  const third = (await start()).json();
  assert.equal((await submit(third.challengeId, null)).json().success, false);
  assert.equal(saved.mock.callCount(), 2);
  await assert.rejects(readFile(cookiePath), { code: "ENOENT" });
});
