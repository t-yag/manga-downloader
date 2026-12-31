import fs from "node:fs/promises";
import path from "node:path";
import type { Page } from "puppeteer";
import sharp from "sharp";
import { logger } from "../../logger.js";
import type { startKindleDebug } from "./debug.js";

function captureVisiblePage(trim: boolean, diagnose: boolean) {
  const images = document.querySelectorAll<HTMLImageElement>(".kg-full-page-img img");
  for (const img of images) {
    const rect = img.getBoundingClientRect();
    if (Math.abs(rect.left) >= 10 || !img.src.startsWith("blob:")) continue;

    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to get canvas context");
    ctx.drawImage(img, 0, 0);

    // Inspect lossless pixels. A single non-black or translucent pixel stops the scan.
    let rows = 0;
    if (trim) {
      const limit = Math.floor(height / 10) + 1;
      const edges = [false, true].map((bottom) => {
        const pixels = ctx.getImageData(0, bottom ? height - limit : 0, width, limit).data;
        for (let row = 0; row < limit; row++) {
          const start = (bottom ? limit - row - 1 : row) * width * 4;
          for (let i = start; i < start + width * 4; i += 4) {
            if (pixels[i] || pixels[i + 1] || pixels[i + 2] || pixels[i + 3] !== 255) return row;
          }
        }
        return limit;
      });
      rows = Math.min(...edges);
    }

    return {
      width, height, rows,
      png: trim || diagnose ? canvas.toDataURL("image/png") : undefined,
      jpeg: trim ? undefined : canvas.toDataURL("image/jpeg", 0.95),
      display: {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        left: rect.left, top: rect.top, width: rect.width, height: rect.height,
      },
    };
  }
  throw new Error("No visible page image found");
}

type Display = ReturnType<typeof captureVisiblePage>["display"];

export class KindleCapture {
  private pending: Array<{ number: number; file: string; width: number; height: number; display: Display }> = [];
  private commonRows = Infinity;
  private minHeight = Infinity;
  private tempDir?: string;
  totalSize = 0;

  constructor(
    private outputDir: string,
    private trim: boolean,
    private saveDebug?: Awaited<ReturnType<typeof startKindleDebug>>,
  ) {}

  async add(page: Page, number: number) {
    const result = await page.evaluate(captureVisiblePage, this.trim, Boolean(this.saveDebug));
    const { width, height, rows, display } = result;
    const png = result.png && Buffer.from(result.png.split(",")[1], "base64");
    if (result.jpeg) {
      const jpeg = Buffer.from(result.jpeg.split(",")[1], "base64");
      await this.save(number, jpeg, display, png || undefined);
      return;
    }
    if (!png) throw new Error("Missing Kindle page image");

    // Stage lossless pages on disk so a late, narrower border also affects page one.
    this.tempDir ??= await fs.mkdtemp(path.join(this.outputDir, ".kindle-"));
    const file = path.join(this.tempDir, number + ".png");
    await fs.writeFile(file, png);
    this.pending.push({ number, file, width, height, display });
    this.commonRows = Math.min(this.commonRows, rows);
    this.minHeight = Math.min(this.minHeight, height);
  }

  async *finish() {
    if (!this.pending.length) return;
    // Reject isolated hairlines and implausibly large borders (e.g. all-black books).
    const rows = this.commonRows >= 2 && this.commonRows <= this.minHeight / 10 ? this.commonRows : 0;
    logger.info({ rows, pages: this.pending.length },
      "Applying common Kindle page crop");
    for (const { number, file, width, height, display } of this.pending) {
      const png = await fs.readFile(file);
      const image = sharp(png).flatten({ background: "black" });
      if (rows) image.extract({ left: 0, top: rows, width, height: height - 2 * rows });
      const jpeg = await image.jpeg({ quality: 95 }).toBuffer();
      await this.save(number, jpeg, display, png);
      await fs.unlink(file);
      yield number;
    }
  }

  private async save(number: number, jpeg: Buffer, display: Display, png?: Buffer) {
    const name = String(number).padStart(4, "0") + ".jpg";
    await fs.writeFile(path.join(this.outputDir, name), jpeg);
    this.totalSize += jpeg.length;
    if (this.saveDebug && png) {
      try {
        await this.saveDebug(number, png, jpeg, display);
      } catch (err) {
        logger.warn({ err }, "Disabling Kindle page diagnostics for this job");
        this.saveDebug = undefined;
      }
    }
  }

  async cleanup() {
    if (this.tempDir) await fs.rm(this.tempDir, { recursive: true, force: true });
  }
}
