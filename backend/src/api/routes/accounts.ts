import type { FastifyInstance } from "fastify";
import { db, schema } from "../../db/index.js";
import { eq } from "drizzle-orm";
import { registry } from "../../plugins/registry.js";
import fs from "fs/promises";
import path from "path";
import { BookLiveAuth } from "../../plugins/booklive/auth.js";
import { LoginChallenge } from "../../plugins/login-challenge.js";
import { DmmBooksAuth } from "../../plugins/dmmbooks/auth.js";
import { normalizeImportedCookies } from "../../plugins/import-cookies.js";

/** Check if a cookie file exists and read basic session info */
async function getSessionStatus(
  cookiePath: string | null,
  pluginId: string,
): Promise<{
  hasCookies: boolean;
  cookieCount: number;
  expiresAt: string | null;
}> {
  if (!cookiePath) return { hasCookies: false, cookieCount: 0, expiresAt: null };

  try {
    const data = await fs.readFile(cookiePath, "utf-8");
    const cookies = JSON.parse(data) as Array<{ name: string; expires?: number }>;
    if (!Array.isArray(cookies) || cookies.length === 0) {
      return { hasCookies: false, cookieCount: 0, expiresAt: null };
    }

    // BookLive rotates a session cookie without a fixed login expiry.
    if (pluginId === "booklive") {
      return { hasCookies: true, cookieCount: cookies.length, expiresAt: null };
    }

    // Find the earliest expiry among auth-relevant cookies for this plugin
    const authNames = registry.get(pluginId)?.manifest.authCookieNames ?? [];
    const authCookies = authNames.length > 0
      ? cookies.filter((c) => authNames.includes(c.name))
      : cookies;
    const validExpiries = authCookies
      .filter((c) => c.expires && c.expires > 0)
      .map((c) => c.expires!);
    const earliest = validExpiries.length > 0 ? Math.min(...validExpiries) : null;

    return {
      hasCookies: true,
      cookieCount: cookies.length,
      expiresAt: earliest ? new Date(earliest * 1000).toISOString() : null,
    };
  } catch {
    return { hasCookies: false, cookieCount: 0, expiresAt: null };
  }
}

type LoginResult = { success: true; message: string } | { status: number; error: string };

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  const pendingLogins = new Map<number, {
    challenge: LoginChallenge;
    pluginId: string;
    completion: Promise<LoginResult>;
  }>();
  // List accounts (credentials are masked, includes session status)
  app.get("/api/accounts", async () => {
    const accts = db.select().from(schema.accounts).all();
    const results = await Promise.all(
      accts.map(async (a) => ({
        ...a,
        credentials: "***", // Never expose credentials
        session: await getSessionStatus(a.cookiePath, a.pluginId),
      }))
    );
    return results;
  });

  // Create account
  app.post("/api/accounts", async (request, reply) => {
    const { pluginId, label, credentials = {} } = request.body as {
      pluginId: string;
      label?: string;
      credentials?: Record<string, string>;
    };

    const plugin = registry.get(pluginId);
    if (!plugin) {
      return reply.status(400).send({ error: `Plugin "${pluginId}" not found` });
    }

    const cookiePath = `data/cookies/${pluginId}_${Date.now()}.json`;

    const result = db
      .insert(schema.accounts)
      .values({
        pluginId,
        label: label ?? pluginId,
        credentials: JSON.stringify(credentials), // TODO: encrypt
        cookiePath,
      })
      .returning()
      .get();

    return {
      ...result,
      credentials: "***",
    };
  });

  // Update account
  app.put("/api/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { label, credentials } = request.body as {
      label?: string;
      credentials?: Record<string, string>;
    };

    const updates: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
    };
    if (label !== undefined) updates.label = label;
    if (credentials !== undefined) updates.credentials = JSON.stringify(credentials);

    const result = db
      .update(schema.accounts)
      .set(updates)
      .where(eq(schema.accounts.id, Number(id)))
      .run();

    if (result.changes === 0) {
      return reply.status(404).send({ error: "Account not found" });
    }

    return { message: "Account updated" };
  });

  // Delete account
  app.delete("/api/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const accountId = Number(id);

    const account = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.id, accountId))
      .get();

    if (!account) return reply.status(404).send({ error: "Account not found" });

    // Clear FK references in jobs before deleting
    db.update(schema.jobs)
      .set({ accountId: null })
      .where(eq(schema.jobs.accountId, accountId))
      .run();

    // Delete cookie file if it exists
    if (account.cookiePath) {
      await fs.unlink(account.cookiePath).catch(() => {});
    }

    db.delete(schema.accounts)
      .where(eq(schema.accounts.id, accountId))
      .run();

    return { message: "Account deleted" };
  });

  // Login account (execute browser login and save cookies)
  app.post("/api/accounts/:id/login", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { method } = (request.body as { method?: string } | null) ?? {};

    const account = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.id, Number(id)))
      .get();

    if (!account) return reply.status(404).send({ error: "Account not found" });

    const plugin = registry.get(account.pluginId);
    if (!plugin?.auth) {
      return reply.status(400).send({ error: "Plugin does not support auth" });
    }

    if (!account.cookiePath) {
      return reply.status(500).send({ error: "Account has no cookie path configured" });
    }

    const auth = account.pluginId === "booklive" ? new BookLiveAuth()
      : account.pluginId === "dmmbooks" ? new DmmBooksAuth() : plugin.auth;
    const supportsCode = auth instanceof BookLiveAuth || auth instanceof DmmBooksAuth;
    const challenge = supportsCode && method !== "browser"
      ? new LoginChallenge()
      : undefined;

    if (pendingLogins.has(account.id)) {
      return reply.status(409).send({ error: `${plugin.manifest.name} のログインが進行中です` });
    }

    const login = async (cookiePath: string): Promise<LoginResult> => {
      try {
        const credentials = method === "browser" ? {} : JSON.parse(account.credentials);
        if (challenge && (!credentials.email || !credentials.password)) {
          return { status: 400, error: `${plugin.manifest.name} のメールアドレスとパスワードを入力してください` };
        }
        const success = supportsCode
          ? await auth.login(credentials, challenge?.requestCode)
          : await auth.login(credentials);
        if (!success) {
          return { status: 401, error: challenge
            ? `${plugin.manifest.name} のログインを完了できませんでした。メールアドレス、パスワード、認証コードを確認してやり直してください`
            : "Login failed" };
        }

        const current = db.select().from(schema.accounts).where(eq(schema.accounts.id, account.id)).get();
        if (current?.cookiePath !== cookiePath || current.credentials !== account.credentials) {
          return { status: 409, error: "アカウント情報が変更されました。ログインをやり直してください" };
        }
        await fs.mkdir(path.dirname(cookiePath), { recursive: true });
        await auth.saveSession(cookiePath);

        db.update(schema.accounts)
          .set({ updatedAt: new Date().toISOString() })
          .where(eq(schema.accounts.id, account.id))
          .run();

        return { success: true, message: "Login successful" };
      } catch {
        return { status: 500, error: "ログインを完了できませんでした" };
      }
    };

    const completion = login(account.cookiePath);
    if (challenge) {
      pendingLogins.set(account.id, { challenge, completion, pluginId: account.pluginId });
      void completion.finally(() => pendingLogins.delete(account.id));

      const result = await Promise.race([
        completion,
        challenge.requested.then(() => ({ challengeId: challenge.id })),
      ]);
      if ("status" in result) return reply.status(result.status).send({ error: result.error });
      if ("challengeId" in result) {
        return {
          success: false, challengeId: result.challengeId, pluginId: account.pluginId,
          message: account.pluginId === "dmmbooks"
            ? "6桁のワンタイムパスワードを入力してください"
            : "メールの認証コードを入力してください",
        };
      }
      return result;
    }

    const result = await completion;
    if ("status" in result) return reply.status(result.status).send({ error: result.error });
    return result;
  });

  app.post("/api/accounts/:id/login/email-code", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { challengeId, code } = (request.body as { challengeId?: string; code?: string | null }) ?? {};
    const login = pendingLogins.get(Number(id));
    const isDmm = login?.pluginId === "dmmbooks";
    const pattern = isDmm ? /^\d{6}$/ : /^[A-Za-z0-9]{4,12}$/;
    if (code !== null && (typeof code !== "string" || !pattern.test(code))) {
      return reply.status(400).send({ error: isDmm
        ? "6桁のワンタイムパスワードを入力してください"
        : "メールに記載された認証コードを入力してください" });
    }
    if (!login || login.challenge.id !== challengeId || !login.challenge.respond(code ?? null)) {
      return reply.status(409).send({ error: "認証コードの受付は終了しました。ログインをやり直してください" });
    }
    const result = await login.completion;
    if (code === null) return { success: false, message: "ログインをキャンセルしました" };
    if ("status" in result) return reply.status(result.status).send({ error: result.error });
    return result;
  });

  // Import cookies from structured auth cookie data
  app.post("/api/accounts/:id/import-cookies", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { cookies: inputCookies, cookieHeader } = request.body as {
      cookies?: unknown;
      cookieHeader?: string;
    };

    if ((!Array.isArray(inputCookies) || inputCookies.length === 0) && !cookieHeader?.trim()) {
      return reply.status(400).send({ error: "cookies array is required" });
    }

    const account = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.id, Number(id)))
      .get();

    if (!account) return reply.status(404).send({ error: "Account not found" });

    if (!account.cookiePath) {
      return reply.status(500).send({ error: "Account has no cookie path configured" });
    }

    const plugin = registry.get(account.pluginId);
    if (!plugin?.auth) {
      return reply.status(400).send({ error: "Plugin does not support auth" });
    }

    try {
      // Infer cookie domain from manifest (authDomain override, or derived from authUrl)
      const domain = plugin.manifest.authDomain
        ?? (plugin.manifest.authUrl ? "." + new URL(plugin.manifest.authUrl).hostname.replace(/^www\./, "") : "");

      let cookies;
      try {
        cookies = normalizeImportedCookies(inputCookies, domain,
          account.pluginId === "booklive" ? cookieHeader : undefined);
      } catch (error) {
        return reply.status(400).send({ error: (error as Error).message });
      }

      if (cookies.length === 0) {
        return reply.status(400).send({ error: "No valid cookies provided" });
      }

      // Validate a candidate before replacing the last saved session.
      const cookieDir = path.dirname(account.cookiePath);
      await fs.mkdir(cookieDir, { recursive: true });
      const candidate = account.cookiePath + ".import-" + crypto.randomUUID();
      const auth = account.pluginId === "booklive" ? new BookLiveAuth() : plugin.auth;
      let valid = false;
      try {
        await fs.writeFile(candidate, JSON.stringify(cookies, null, 2), { mode: 0o600 });
        await auth.loadSession(candidate);
        valid = await auth.validateSession();
        if (valid) {
          await fs.rename(candidate, account.cookiePath);
          await plugin.auth.loadSession(account.cookiePath);
        }
      } finally {
        await fs.rm(candidate, { force: true });
        if (!valid && account.pluginId !== "booklive") await plugin.auth.loadSession(account.cookiePath);
      }

      db.update(schema.accounts)
        .set({ updatedAt: new Date().toISOString() })
        .where(eq(schema.accounts.id, Number(id)))
        .run();

      return {
        success: true,
        valid,
        cookieCount: cookies.length,
        message: valid
          ? `${cookies.length}個のCookieをインポートしました（セッション有効）`
          : `BookLiveなど接続先で認証できませんでした。ログイン済みブラウザのCookie一式を確認してください（保存済みCookieは変更していません）`,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.status(500).send({ error: `Cookie import failed: ${msg}` });
    }
  });

  // Clear account session (delete cookie file)
  app.post("/api/accounts/:id/clear-session", async (request, reply) => {
    const { id } = request.params as { id: string };

    const account = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.id, Number(id)))
      .get();

    if (!account) return reply.status(404).send({ error: "Account not found" });

    if (account.cookiePath) {
      try {
        await fs.unlink(account.cookiePath);
      } catch (e: any) {
        if (e.code !== "ENOENT") throw e;
      }
    }

    return { message: "Session cleared" };
  });

  // Validate account session
  app.post("/api/accounts/:id/validate", async (request, reply) => {
    const { id } = request.params as { id: string };

    const account = db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.id, Number(id)))
      .get();

    if (!account) return reply.status(404).send({ error: "Account not found" });

    const plugin = registry.get(account.pluginId);
    if (!plugin?.auth) {
      return reply.status(400).send({ error: "Plugin does not support auth" });
    }

    try {
      const auth = account.pluginId === "booklive" ? new BookLiveAuth() : plugin.auth;
      if (account.cookiePath) {
        await auth.loadSession(account.cookiePath);
      }
      const valid = await auth.validateSession();
      return { valid };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { valid: false, error: msg };
    }
  });
}
