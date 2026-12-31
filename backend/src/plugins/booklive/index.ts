import { acceptCookies, cookieHeader, mergeCookies, validateBookLiveCookies } from "./session.js";
import type {
  Plugin,
  Downloader,
  DownloadJob,
  DownloadProgress,
  DownloadResult,
  SessionData,
  UrlParser,
  ParsedUrl,
  AvailabilityChecker,
  VolumeAvailability,
  VolumeQuery,
} from "../base.js";
import { BookLiveAuth } from "./auth.js";
import { BookLiveScraper } from "./scraper.js";
import { BinbEngine } from "../binb/engine.js";
import { logger } from "../../logger.js";
import * as cheerio from "cheerio";

/**
 * BookLive URL parser
 * Handles:
 *   https://booklive.jp/product/index/title_id/2122098             → title page
 *   https://booklive.jp/product/index/title_id/2122098/vol.2       → volume page
 *   https://booklive.jp/product/index/title_id/2122098/vol_no/002  → volume page (alt)
 *   https://booklive.jp/bviewer/?cid=2122098_002                   → reader
 */
class BookLiveUrlParser implements UrlParser {
  canHandle(url: string): boolean {
    return /booklive\.jp/.test(url);
  }

  parse(url: string): ParsedUrl {
    // Reader URL: /bviewer/?cid=2122098_002
    const readerMatch = url.match(/cid=(\d+)_(\d+)/);
    if (readerMatch) {
      return {
        pluginId: "booklive",
        titleId: readerMatch[1],
        volume: parseInt(readerMatch[2]),
        type: "reader",
      };
    }

    // Volume page: /title_id/2122098/vol.2 or /title_id/2122098/vol_no/002
    const volMatch = url.match(/title_id\/(\d+)\/(?:vol\.(\d+)|vol_no\/(\d+))/);
    if (volMatch) {
      return {
        pluginId: "booklive",
        titleId: volMatch[1],
        volume: parseInt(volMatch[2] ?? volMatch[3]),
        type: "volume",
      };
    }

    // Title page: /title_id/2122098
    const titleMatch = url.match(/title_id\/(\d+)/);
    if (titleMatch) {
      return { pluginId: "booklive", titleId: titleMatch[1], type: "title" };
    }

    throw new Error("Unrecognized BookLive URL format");
  }
}

const log = logger.child({ module: "BookLive" });

/**
 * BookLive availability checker
 * Scrapes the authenticated title page HTML to detect purchased/free/not-purchased volumes.
 *
 * Per-volume detection via .button_area inside .item containers:
 *   - a.bl-bviewer.read_action with text "読む" (not "試し読み") → purchased
 *   - a.free_reading → free
 *   - a.cart_action.cart_in → not_purchased
 *
 * Volume number from data-vol attribute on buttons (zero-padded 3 digits, e.g. "002").
 */
class BookLiveAvailabilityChecker implements AvailabilityChecker {
  private readonly baseUrl = "https://booklive.jp";

  async checkAvailability(
    titleId: string,
    volumes: VolumeQuery[],
    session: SessionData | null
  ): Promise<VolumeAvailability[]> {
    if (!session || !(await validateBookLiveCookies(session))) {
      throw new Error("BookLiveの認証が無効です。Cookie一式を再インポートしてください");
    }

    log.info(`Checking ${volumes.length} volume(s) for titleId=${titleId}`);

    const url = `${this.baseUrl}/product/index/title_id/${titleId}`;
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Cookie: cookieHeader(session.cookies, new URL(url).pathname),
      },
      signal: AbortSignal.timeout(30000),
    });

    const loginRequired = "BookLive に再ログインし、設定で Cookie を更新してから同期してください";
    if ([401, 403].includes(response.status) || (response.url && new URL(response.url).pathname.startsWith("/login"))) {
      log.warn({ status: response.status }, "BookLive product page rejected session");
      throw new Error(loginRequired);
    }
    if (!response.ok) {
      log.error(`Failed to fetch title page: HTTP ${response.status}`);
      throw new Error(`BookLive の作品ページを取得できませんでした (HTTP ${response.status})`);
    }

    const html = await response.text();
    const $ = cheerio.load(html);

    const loginState = $("script:not([src])").map((_, script) =>
      $(script).text().match(/^\s*(?:var|let|const)\s+isLogin\s*=\s*(true|false)\s*;/m)?.[1]
    ).get()[0];
    if (loginState !== "true") log.warn({ guest: loginState === "false" }, "BookLive product login check failed");
    if (loginState === "false") throw new Error(loginRequired);
    if (loginState !== "true") throw new Error("BookLive のログイン状態を確認できませんでした。購入状態の同期を中止しました");

    acceptCookies(session, response, new URL(response.url || url).pathname);

    // Build a map of volume number → status
    const statusMap = new Map<number, {
      available: boolean;
      reason: string;
      overrideReaderUrl?: string;
      overrideContentKey?: string;
    }>();

    // Parse each volume item block
    $(".item .button_area").each((_, el) => {
      const $area = $(el);

      // Readable: a.read_action with text starting with "読む" (not "試し読み")
      // "読む" → purchased, "読む 4/9まで" → free (added to bookshelf)
      // data-title may differ from the original titleId for free volumes (e.g. 60218666 vs 10015738)
      const readBtn = $area.find("a.bl-bviewer.read_action");
      if (readBtn.length) {
        const readText = readBtn.text().trim();
        const volStr = readBtn.attr("data-vol");
        if (volStr && readText.startsWith("読む") && readText !== "試し読み") {
          const vol = parseInt(volStr, 10);
          const reason = readText === "読む" ? "purchased" : "free";
          const btnTitleId = readBtn.attr("data-title");

          let overrideReaderUrl: string | undefined;
          let overrideContentKey: string | undefined;
          if (btnTitleId && /^\d+$/.test(btnTitleId)) {
            const cid = `${btnTitleId}_${String(vol).padStart(3, "0")}`;
            overrideReaderUrl = `https://booklive.jp/bviewer/?cid=${cid}`;
            overrideContentKey = cid;
          }

          statusMap.set(vol, { available: true, reason, overrideReaderUrl, overrideContentKey });
          return;
        }
      }

      // Current buttons use data attributes, older pages use a purchase link.
      const freeBtn = $area.find("a.free_reading").first();
      if (freeBtn.length) {
        const href = freeBtn.attr("href") ?? "";
        const freeTitleId = freeBtn.attr("data-title")?.match(/^\d+$/)?.[0]
          ?? href.match(/title_id\/(\d+)/)?.[1];
        const volStr = freeBtn.attr("data-vol")?.match(/^\d+$/)?.[0]
          ?? href.match(/vol_no\/(\d+)/)?.[1]
          ?? $area.closest(".item").find("a.cart_action[data-vol]").attr("data-vol");
        if (freeTitleId && volStr && /^\d+$/.test(volStr)) {
          const vol = Number(volStr);
          const cid = `${freeTitleId}_${String(vol).padStart(3, "0")}`;
          statusMap.set(vol, {
            available: true,
            reason: "free",
            overrideReaderUrl: `https://booklive.jp/bviewer/?cid=${cid}`,
            overrideContentKey: cid,
          });
        }
        return;
      }

      // Not purchased: a.cart_action
      const cartBtn = $area.find("a.cart_action[data-vol]");
      if (cartBtn.length) {
        const volStr = cartBtn.attr("data-vol");
        if (volStr) {
          const vol = parseInt(volStr, 10);
          if (!statusMap.has(vol)) {
            statusMap.set(vol, { available: false, reason: "not_purchased" });
          }
        }
      }
    });

    log.info(`Parsed ${statusMap.size} volumes from HTML`);

    // Map results for requested volumes
    const results: VolumeAvailability[] = volumes.map((vq) => {
      const status = statusMap.get(vq.volume);
      if (status) {
        return {
          volume: vq.volume,
          available: status.available,
          reason: status.reason,
          overrideReaderUrl: status.overrideReaderUrl,
          overrideContentKey: status.overrideContentKey,
        };
      }
      return { volume: vq.volume, available: false, reason: "unknown" };
    });

    const availableCount = results.filter((r) => r.available).length;
    log.info(`Result: ${availableCount}/${results.length} available`);

    return results;
  }
}

export async function refreshBookLiveVolume(
  checker: AvailabilityChecker,
  titleId: string,
  volume: number,
  session: SessionData | null,
  metadata: Record<string, unknown>,
) {
  const [current] = await checker.checkAvailability(titleId, [{ volume }], session);
  if (!current?.available || !current.overrideContentKey || !current.overrideReaderUrl) {
    throw new Error(current?.reason === "not_purchased"
      ? "BookLive でこの巻は現在無料公開されていません"
      : "BookLive の最新の閲覧情報を確認できませんでした");
  }
  return {
    reason: current.reason,
    metadata: {
      ...metadata,
      readerUrl: current.overrideReaderUrl,
      contentKey: current.overrideContentKey,
    },
  };
}

class BookLiveDownloader implements Downloader {
  async *download(
    job: DownloadJob,
    session: SessionData | null
  ): AsyncGenerator<DownloadProgress, DownloadResult> {
    const engine = new BinbEngine(
      process.env.BOOKLIVE_DEBUG_STRIPS === "1" ? "data/booklive-debug" : undefined,
    );

    try {
      await engine.init(job.readerUrl, job.outputDir, session?.cookies || null);
      const result = yield* engine.download(job);
      if (session) {
        try {
          mergeCookies(session, await engine.getCookies());
        } catch {
          log.warn("Could not save BookLive reader cookies after download");
        }
      }
      return result;
    } finally {
      await engine.close();
    }
  }
}

export function createBookLivePlugin(): Plugin {
  return {
    manifest: {
      id: "booklive",
      name: "BookLive",
      version: "1.0.0",
      contentType: "series",
      loginMethods: ["credentials", "browser", "cookie_import"],
      authCookieNames: ["PHPSESSID", "BL_MEM", "BL_TK", "BL_ATL"],
      authUrl: "https://booklive.jp/login",
      authDomain: ".booklive.jp",
      supportedFeatures: {
        search: false,
        metadata: true,
        download: true,
        auth: true,
        newReleaseCheck: false,
      },
    },
    urlParser: new BookLiveUrlParser(),
    auth: new BookLiveAuth(),
    metadata: new BookLiveScraper(),
    availabilityChecker: new BookLiveAvailabilityChecker(),
    downloader: new BookLiveDownloader(),
    async dispose() {
      log.info("Plugin disposed");
    },
  };
}
