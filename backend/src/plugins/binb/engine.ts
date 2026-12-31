import { Browser, Page } from 'puppeteer';
import sharp from 'sharp';
import fs from 'fs/promises';
import path from 'path';
import { logger } from '../../logger.js';
import { launchBrowser } from '../browser.js';
import type {
  DownloadJob,
  DownloadProgress,
  DownloadResult,
  CookieData,
} from '../base.js';

const log = logger.child({ module: 'BinbEngine' });

interface Strip {
  url: string;
  top: number;
  left: number;
  width: number;
  height: number;
  contentId: string;
}

export class BinbEngine {
  constructor(private readonly debugRoot?: string) {}

  private browser: Browser | null = null;
  private page: Page | null = null;
  /** Map of blob URL → captured image buffer */
  private blobBuffers: Map<string, Buffer> = new Map();
  private totalPages: number = 0;

  async init(readerUrl: string, outputDir: string, cookies: CookieData[] | null) {
    log.info('Initializing...');

    await fs.mkdir(outputDir, { recursive: true });

    // Use portrait viewport to force single-page display mode
    this.browser = await launchBrowser({
      defaultViewport: { width: 800, height: 1200 },
    });
    this.page = await this.browser.newPage();

    // Set authentication cookies
    if (cookies && cookies.length > 0) {
      const puppeteerCookies = cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        ...(typeof cookie.expires === 'number' && cookie.expires > 0
          ? { expires: cookie.expires }
          : {}),
      }));
      await this.page.setCookie(...puppeteerCookies);
      log.info(`Cookies set: ${cookies.length}`);
    }

    // Capture all blob image responses into the map (keyed by URL)
    this.page.on('response', async (response) => {
      const url = response.url();
      if (
        url.startsWith('blob:') &&
        response.headers()['content-type']?.includes('image/')
      ) {
        try {
          const buffer = await response.buffer();
          this.blobBuffers.set(url, buffer);
        } catch (e: any) {
          if (
            !e.message?.includes('preflight') &&
            !e.message?.includes('Could not load response body')
          ) {
            log.error(`Failed to capture blob: ${e.message}`);
          }
        }
      }
    });

    log.info('Browser initialized');

    // Load reader page
    log.info(`Loading reader: ${readerUrl}`);
    await this.page.goto(readerUrl, {
      waitUntil: 'networkidle2',
      timeout: 60000,
    });

    // Wait for slider to become available (indicates viewer is ready)
    this.totalPages = await this.waitForSlider();

    log.info(`Reader loaded, ${this.blobBuffers.size} blobs captured, totalPages=${this.totalPages}`);
  }

  /**
   * Wait for the jQuery UI slider to become available, then read total page count.
   * Replaces fixed 3s wait + separate detection step.
   */
  private async waitForSlider(timeoutMs = 15000): Promise<number> {
    if (!this.page) return 0;

    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      try {
        const sliderMax = await this.page.evaluate(
          `(function() {
            try {
              if (window.jQuery && document.getElementById('slider')) {
                return window.jQuery('#slider').slider('option', 'max');
              }
            } catch(e) {}
            return null;
          })()`
        );

        if (typeof sliderMax === 'number' && sliderMax > 0) {
          log.info(`Slider max: ${sliderMax}`);
          return sliderMax + 1;
        }
      } catch { /* not ready yet */ }

      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    log.error('Could not detect total pages from slider');
    return 0;
  }

  /**
   * Navigate to a specific page and wait for its blob URLs to appear in the DOM.
   * Combines navigation + DOM polling to eliminate fixed waits.
   * Returns strips in display order, relative to the page in CSS pixels.
   */
  private async navigateAndGetStrips(pageIndex: number, timeoutMs = 10000): Promise<Strip[]> {
    if (!this.page) throw new Error('Page not initialized');

    await this.page.evaluate(
      `BBAppMovePage(JSON.stringify({page: ${pageIndex}}))`
    );

    // Poll DOM until blob URLs appear in the visible content div
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      const strips = await this.page.evaluate(
        `(function() {
          var divs = document.querySelectorAll('[id^="content-p"]');
          for (var i = 0; i < divs.length; i++) {
            var rect = divs[i].getBoundingClientRect();
            if (rect.left >= 0 && rect.left < window.innerWidth) {
              var imgs = divs[i].querySelectorAll('img[src^="blob:"]');
              if (imgs.length === 0) return [];
              var contentId = divs[i].id;
              return Array.from(imgs).map(function(img) {
                var bounds = img.getBoundingClientRect();
                return {
                  url: img.src, contentId: contentId,
                  top: bounds.top - rect.top, left: bounds.left - rect.left,
                  width: bounds.width, height: bounds.height
                };
              }).sort(function(a, b) { return a.top - b.top; });
            }
          }
          return [];
        })()`
      ) as Strip[];

      if (strips.length > 0 && strips.every(s => s.width > 0 && s.height > 0)) {
        return strips;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    log.warn(`Timeout waiting for blob URLs on page ${pageIndex}`);
    return [];
  }

  /**
   * Wait until all blob URLs for a page have been captured.
   */
  private async waitForBlobs(urls: string[], timeoutMs = 10000): Promise<(Buffer | undefined)[]> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const allPresent = urls.every((url) => this.blobBuffers.has(url));
      if (allPresent) {
        return urls.map((url) => this.blobBuffers.get(url)!);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Return whatever we have
    log.warn(`Timeout waiting for blobs (got ${urls.filter((u) => this.blobBuffers.has(u)).length}/${urls.length})`);
    // Preserve missing slots so later strips keep their original coordinates.
    return urls.map((url) => this.blobBuffers.get(url));
  }

  private async saveDebugPage(
    dir: string, job: DownloadJob, pageNumber: number, strips: Strip[], buffers: (Buffer | undefined)[]
  ) {
    const pageDir = path.join(dir, `page_${String(pageNumber).padStart(3, '0')}`);
    await fs.mkdir(pageDir);
    const entries = [];
    for (const [i, { url: _, ...placement }] of strips.entries()) {
      const buffer = buffers[i];
      if (!buffer) {
        entries.push({ ...placement, file: null });
        continue;
      }
      const meta = await sharp(buffer).metadata();
      const file = `strip_${String(i + 1).padStart(2, '0')}.${meta.format}`;
      await fs.writeFile(path.join(pageDir, file), buffer);
      entries.push({ ...placement, file, sourceWidth: meta.width, sourceHeight: meta.height });
    }
    const { jobId, titleId, volume } = job;
    const layout = { jobId, titleId, volume, pageNumber, strips: entries };
    await fs.writeFile(path.join(pageDir, 'layout.json'), JSON.stringify(layout, null, 2));
  }

  private async combineStrips(
    strips: Strip[],
    captured: (Buffer | undefined)[],
    pageNumber: number,
    outputDir: string
  ): Promise<void> {
    const outputPath = path.join(outputDir, `page_${String(pageNumber).padStart(3, '0')}.jpg`);
    const buffers = strips.map((_, i) => {
      const buffer = captured[i];
      if (!buffer) throw new Error(`Missing strip ${i + 1} on page ${pageNumber}`);
      return buffer;
    });
    if (buffers.length === 1) {
      await sharp(buffers[0]).jpeg({ quality: 95 }).toFile(outputPath);
      return;
    }

    const metadata = await Promise.all(buffers.map(buffer => sharp(buffer).metadata()));
    // The viewer scales the page uniformly. Convert absolute offsets from the
    // content origin once, avoiding accumulated rounding errors between strips.
    const scale = metadata[0].width! / strips[0].width;
    const originX = Math.min(...strips.map(s => s.left));
    const originY = Math.min(...strips.map(s => s.top));
    const layers = strips.map((strip, i) => ({
      input: buffers[i],
      left: Math.round((strip.left - originX) * scale),
      top: Math.round((strip.top - originY) * scale),
    }));
    const width = Math.max(...layers.map((layer, i) => layer.left + metadata[i].width!));
    const height = Math.max(...layers.map((layer, i) => layer.top + metadata[i].height!));

    await sharp({
      create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
    }).composite(layers).jpeg({ quality: 95 }).toFile(outputPath);
  }

  async *download(
    job: DownloadJob
  ): AsyncGenerator<DownloadProgress, DownloadResult> {
    const startTime = Date.now();

    if (this.totalPages === 0) {
      throw new Error('Total pages not detected');
    }

    log.info(`Starting download: ${this.totalPages} pages`);

    yield {
      phase: 'init',
      progress: 0,
      totalPages: this.totalPages,
      message: `Downloading ${this.totalPages} pages`,
    };

    let savedPages = 0;
    let debugDir: string | undefined;
    if (this.debugRoot) {
      try {
        await fs.mkdir(this.debugRoot, { recursive: true });
        debugDir = await fs.mkdtemp(path.join(this.debugRoot, `job_${job.jobId}_`));
        log.info(`Saving strip layouts to ${debugDir}`);
      } catch (err) {
        log.warn(`Cannot create strip debug directory: ${err}`);
      }
    }

    // BBAppMovePage page index: 0 = cover (first page), totalPages-1 = last page
    // Output: page_001.jpg = cover, page_059.jpg = last
    for (let pageIndex = 0; pageIndex < this.totalPages; pageIndex++) {
      // Navigate and wait for blob URLs to appear in DOM
      const strips = await this.navigateAndGetStrips(pageIndex);
      const blobUrls = strips.map(strip => strip.url);

      if (blobUrls.length === 0) {
        log.error(`No blob URLs for page ${pageIndex}, skipping`);
        continue;
      }

      // Wait for all blob buffers to be captured
      const captured = await this.waitForBlobs(blobUrls);
      const pageNum = pageIndex + 1;
      if (debugDir) {
        try {
          await this.saveDebugPage(debugDir, job, pageNum, strips, captured);
        } catch (err) {
          log.warn(`Disabling strip debug output after failure on page ${pageNum}: ${err}`);
          debugDir = undefined;
        }
      }
      await this.combineStrips(strips, captured, pageNum, job.outputDir);
      savedPages++;

      // Free captured blobs for this page to limit memory usage
      for (const url of blobUrls) {
        this.blobBuffers.delete(url);
      }

      const progress = (pageIndex + 1) / this.totalPages;

      yield {
        phase: 'downloading',
        progress,
        currentPage: pageIndex + 1,
        totalPages: this.totalPages,
        message: `${pageIndex + 1}/${this.totalPages}`,
      };
    }

    const totalTime = Date.now() - startTime;

    // Get file size
    const files = await fs.readdir(job.outputDir);
    const imageFiles = files.filter((f) => f.startsWith('page_') && f.endsWith('.jpg'));
    let totalSize = 0;
    for (const file of imageFiles) {
      const stat = await fs.stat(path.join(job.outputDir, file));
      totalSize += stat.size;
    }

    log.info(`Download complete: ${savedPages}/${this.totalPages} pages in ${totalTime}ms`);

    yield {
      phase: 'done',
      progress: 1.0,
      totalPages: savedPages,
      message: 'Download completed',
    };

    return {
      totalPages: savedPages,
      totalTime,
      filePath: job.outputDir,
      fileSize: totalSize,
    };
  }

  async getCookies(): Promise<CookieData[]> {
    if (!this.browser) return [];
    return (await this.browser.cookies()).map(({ name, value, domain, path, expires }) =>
      ({ name, value, domain, path, expires }));
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
      log.info('Browser closed');
    }
  }
}
