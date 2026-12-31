import * as cheerio from "cheerio";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { parseCookie } from "undici";
import { logger } from "../../logger.js";
import type { CookieData, SessionData } from "../base.js";

const log = logger.child({ module: "BookLiveSession" });
const host = "booklive.jp";
const rootDomain = (domain: string) => domain === host || domain === "." + host;

export function saveCookies(file: string, cookies: CookieData[]) {
  const temp = file + "." + crypto.randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(cookies, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class BookLiveSession implements SessionData {
  constructor(public cookies: CookieData[], private readonly file: string) {}

  update(next: CookieData[]) {
    // Keep the comparison and rename together within the backend process.
    // A reader can finish after another job, a fresh login, or a session clear.
    let saved: CookieData[];
    try {
      saved = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
      log.info("Skipped refresh after session clear");
      return;
    }
    if (JSON.stringify(saved) !== JSON.stringify(this.cookies)) {
      log.info("Skipped stale cookie refresh");
      this.cookies = saved;
      return;
    }
    saveCookies(this.file, next);
    this.cookies = next;
  }
}

export function cookieHeader(cookies: CookieData[], path: string) {
  const now = Date.now() / 1000;
  return cookies.filter(c => {
    const prefix = c.path || "/";
    return rootDomain(c.domain) && (path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")) &&
      (c.expires == null || c.expires < 0 || c.expires > now);
  }).sort((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1))
    .map(c => c.name + "=" + c.value).join("; ");
}

export function mergeCookies(session: SessionData, updates: CookieData[]) {
  const next = [...session.cookies];
  for (const c of updates) {
    if (!rootDomain(c.domain)) continue;
    const index = next.findIndex(old => rootDomain(old.domain) && old.name === c.name &&
      (old.path || "/") === (c.path || "/"));
    if (c.expires != null && c.expires >= 0 && c.expires <= Date.now() / 1000) {
      if (index >= 0) next.splice(index, 1);
    } else if (index >= 0) next[index] = c;
    else next.push(c);
  }
  if (JSON.stringify(next) === JSON.stringify(session.cookies)) return;
  if (session instanceof BookLiveSession) session.update(next);
  else session.cookies = next;
}

export function acceptCookies(session: SessionData, response: Response, path: string) {
  if (response.url && new URL(response.url).origin !== "https://booklive.jp") return;
  const updates: CookieData[] = [];
  for (const header of response.headers.getSetCookie()) {
    const c = parseCookie(header);
    if (!c?.name || (c.domain && !rootDomain(c.domain))) continue;
    const expires = c.maxAge != null ? Date.now() / 1000 + Math.max(0, c.maxAge)
      : c.expires != null ? Math.max(0, Number(c.expires) / 1000) : -1;
    updates.push({
      name: c.name, value: c.value, domain: c.domain ? "." + host : host,
      path: c.path?.startsWith("/") ? c.path : path.slice(0, path.lastIndexOf("/")) || "/",
      expires,
    });
  }
  mergeCookies(session, updates);
}

export async function validateBookLiveCookies(
  input: SessionData | CookieData[], request: typeof fetch = fetch,
): Promise<boolean> {
  const session = Array.isArray(input) ? { cookies: input } : input;
  const cookie = cookieHeader(session.cookies, "/my/top");
  if (!cookie) {
    log.warn("No unexpired cookies applicable to /my/top");
    return false;
  }
  const response = await request("https://booklive.jp/my/top", {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Cookie: cookie,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  }).catch(error => {
    log.warn("BookLive session check failed during request");
    throw error;
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    const login = location && new URL(location, "https://booklive.jp/my/top").pathname.startsWith("/login");
    log.warn({ status: response.status, loginRedirect: !!login }, "BookLive session check redirected");
    if (login) return false;
    throw new Error("BookLiveの認証確認で予期しないリダイレクトが返りました");
  }
  if (!response.ok) {
    log.warn({ status: response.status }, "BookLive session check HTTP error");
    if (response.status === 401) return false;
    throw new Error("BookLiveの認証確認に失敗しました (HTTP " + response.status + ")");
  }
  const $ = cheerio.load(await response.text());
  const welcome = $("#top_button_4");
  if (welcome.attr("href")?.includes("/login")) {
    log.warn("BookLive returned a guest page");
    return false;
  }
  if (!welcome.text().includes("ようこそ") || !$("a[href*='/my/book-shelf']").length) {
    log.warn("Missing BookLive member page markers");
    throw new Error("BookLiveのログイン状態を確認できませんでした");
  }
  acceptCookies(session, response, "/my/top");
  return true;
}
