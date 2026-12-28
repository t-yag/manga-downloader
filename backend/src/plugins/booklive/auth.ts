/**
 * BookLive authentication provider.
 * Supports three login methods:
 *   1. credentials — auto-fill email/password via Puppeteer (reCAPTCHA may require manual solve)
 *   2. browser    — open booklive.jp in non-headless browser for manual login
 *   3. cookie_import — import cookies via API
 */

import fs from "fs/promises";
import type { Page } from "puppeteer";
import { validateBookLiveCookies } from "./session.js";
import { logger } from "../../logger.js";
import { launchBrowser } from "../browser.js";
import type {
  AuthProvider,
  CredentialField,
  SessionData,
} from "../base.js";

const log = logger.child({ module: "BookLiveAuth" });

const BOOKLIVE_LOGIN_URL = "https://booklive.jp/login";

/** Timeout for manual login (5 minutes) */
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

const CODE_INPUT = "input[data-manga-downloader-email-code]";
const CODE_SUBMIT = "[data-manga-downloader-email-submit]";

async function findEmailCodeForm(page: Page): Promise<boolean> {
  return page.evaluate((inputMarker, submitMarker) => {
    if (location.origin !== "https://booklive.jp") return false;

    for (const form of Array.from(document.forms)) {
      if (new URL(form.action, location.href).origin !== location.origin) continue;
      const submit = [...form.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
        'button, input[type="submit"], input[type="button"]',
      )].find((button) => !button.disabled && button.getClientRects().length > 0 &&
        /^(確定|認証する|認証|確認する|確認)$/.test((button.textContent?.trim() || button.value).trim()) &&
        (!button.hasAttribute("formaction") || new URL(button.formAction).origin === location.origin));
      if (!submit) continue;

      const inputs = [...form.querySelectorAll<HTMLInputElement>("input")].filter((input) =>
        !input.disabled && !input.readOnly && input.getClientRects().length > 0 &&
        ["text", "tel", "number", "password"].includes(input.type));
      const namedInput = inputs.find((input) =>
        input.autocomplete === "one-time-code" ||
        /otp|auth.*code|verif.*code|one.?time|mfa.*code/i.test(input.name + " " + input.id) ||
        Array.from(input.labels ?? []).some((label) => label.textContent?.includes("認証コード")));
      const input = namedInput ?? (inputs.length === 1 &&
        document.body.innerText.includes("認証コード") && !form.querySelector('input[name="pswd"]')
        ? inputs[0] : undefined);
      if (!input) continue;

      input.setAttribute(inputMarker, "");
      submit.setAttribute(submitMarker, "");
      return true;
    }
    return false;
  }, "data-manga-downloader-email-code", "data-manga-downloader-email-submit");
}

export class BookLiveAuth implements AuthProvider {
  private session: SessionData | null = null;

  getCredentialFields(): CredentialField[] {
    return [
      {
        key: "email",
        label: "メールアドレス",
        type: "email",
        required: true,
      },
      {
        key: "password",
        label: "パスワード",
        type: "password",
        required: true,
      },
    ];
  }

  async login(
    credentials: Record<string, string>,
    requestCode?: () => Promise<string | null>,
  ): Promise<boolean> {
    const { email, password } = credentials;
    const hasCredentials = email && password;

    log.info(
      hasCredentials
        ? "Logging in with credentials..."
        : "Opening browser for manual login...",
    );

    const browser = await launchBrowser({ headless: hasCredentials ? true : false });
    let submittedCode = false;
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(LOGIN_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(LOGIN_TIMEOUT_MS);
      // Navigate to login page
      await page.goto(BOOKLIVE_LOGIN_URL, {
        waitUntil: "networkidle2",
        timeout: 60000,
      });

      if (hasCredentials) {
        // Wait for login form
        await page.waitForSelector('input[name="mail_addr"]', { timeout: 30000 });

        // Enter credentials
        await page.type('input[name="mail_addr"]', email, { delay: 80 });
        await page.type('input[name="pswd"]', password, { delay: 80 });

        // Click login button
        const submitButton = await page.$("#login_button_1");
        if (!submitButton) {
          throw new Error("Login button not found");
        }

        await Promise.all([
          page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
          submitButton.click(),
        ]);

        // Handle reCAPTCHA if triggered
        if (page.url().includes("/login/recaptcha")) {
          log.info("reCAPTCHA detected - waiting for manual solution (up to 120s)...");
          await page.waitForFunction(
            () => !window.location.href.includes("/login/recaptcha"),
            { timeout: 120000 }
          );
          log.info("reCAPTCHA solved");
        }
      }

      // Wait for auth cookies (manual login or after auto-fill)
      log.info("Waiting for login to complete...");

      const cdpClient = await page.createCDPSession();
      const hasAuthCookies = async (): Promise<boolean> => {
        const { cookies } = await cdpClient.send("Network.getAllCookies");
        return validateBookLiveCookies(cookies.filter((c: any) =>
          c.domain === "booklive.jp" || c.domain.endsWith(".booklive.jp")));
      };

      let deadline = Date.now() + LOGIN_TIMEOUT_MS;
      let loggedIn = false;
      while (Date.now() < deadline) {
        if (hasCredentials && await findEmailCodeForm(page).catch(() => false)) {
          if (submittedCode || !requestCode) return false;
          const code = await requestCode();
          if (!code || !(await findEmailCodeForm(page))) return false;

          submittedCode = true;
          await page.evaluate((selector) => {
            const input = document.querySelector<HTMLInputElement>(selector);
            if (input) input.value = "";
          }, CODE_INPUT);
          await page.type(CODE_INPUT, code, { delay: 40 });
          await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
            page.click(CODE_SUBMIT),
          ]);
          deadline = Date.now() + 15000;
          continue;
        }
        if (await hasAuthCookies()) {
          loggedIn = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }

      await cdpClient.detach();

      if (!loggedIn) {
        throw new Error("Login timed out: auth cookies not detected");
      }

      log.info(`Login detected via auth cookies, current URL: ${page.url()}`);

      // Wait for page to settle
      await page.waitForNetworkIdle({ idleTime: 2000, timeout: 30000 }).catch(() => {
        log.warn("Network idle timeout, proceeding with cookie capture...");
      });
      await new Promise((r) => setTimeout(r, 2000));

      // Use CDP to get ALL cookies across all domains
      const client = await page.createCDPSession();
      const { cookies } = await client.send("Network.getAllCookies");
      await client.detach();

      // Keep only .booklive.jp cookies
      const blCookies = cookies.filter(
        (c: any) => (c.domain === "booklive.jp" || c.domain.endsWith(".booklive.jp")),
      );

      if (blCookies.length === 0) {
        throw new Error("No BookLive cookies captured after login");
      }

      this.session = {
        cookies: blCookies.map((c: any) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          expires: c.expires,
        })),
      };

      log.info(`Login successful (${blCookies.length} cookies captured)`);
      return true;
    } catch (error: any) {
      log.error(submittedCode ? "Login failed after submitting the email code" : `Login failed: ${error.message}`);
      return false;
    } finally {
      await browser.close();
    }
  }

  async validateSession(): Promise<boolean> {
    if (!this.session || !this.session.cookies || this.session.cookies.length === 0) {
      log.info("No session to validate");
      return false;
    }

    log.info("Validating session...");

    const valid = await validateBookLiveCookies(this.session.cookies);
    log.info(valid ? "Session authenticated by BookLive" : "BookLive rejected session");
    return valid;
  }

  getSession(): SessionData | null {
    return this.session;
  }

  async loadSession(cookiePath: string): Promise<boolean> {
    try {
      const data = await fs.readFile(cookiePath, "utf-8");
      const cookies = JSON.parse(data);
      if (!Array.isArray(cookies) || !cookies.every(c => typeof c.name === "string" && typeof c.value === "string")) {
        this.session = null;
        return false;
      }
      this.session = { cookies };
      log.info(`Session loaded: ${cookies.length} cookies`);
      return true;
    } catch (error: any) {
      this.session = null;
      if (error.code === "ENOENT") {
        log.info("No saved session found");
      } else {
        log.error(`Failed to load session: ${error.message}`);
      }
      return false;
    }
  }

  async saveSession(cookiePath: string): Promise<void> {
    if (!this.session || !this.session.cookies || this.session.cookies.length === 0) {
      log.warn("No session to save");
      return;
    }

    try {
      await fs.writeFile(
        cookiePath,
        JSON.stringify(this.session.cookies, null, 2),
        "utf-8"
      );
      log.info(`Session saved: ${cookiePath}`);
    } catch (error: any) {
      log.error(`Failed to save session: ${error.message}`);
      throw error;
    }
  }
}
