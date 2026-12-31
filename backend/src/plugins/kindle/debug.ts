import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { logger } from "../../logger.js";

async function measureEdges(image: Buffer) {
  const { data, info: { width, height } } = await sharp(image)
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  function countRows(start: number, step: number, transparent: boolean) {
    let rows = 0;
    for (let y = start; y >= 0 && y < height; y += step) {
      let matches = 0;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (transparent ? data[i + 3] <= 8 :
          data[i + 3] >= 247 && Math.max(data[i], data[i + 1], data[i + 2]) <= 16) {
          matches++;
        }
      }
      if (matches < width * 0.99) break;
      rows++;
    }
    return rows;
  }

  return {
    width, height,
    transparent: { top: countRows(0, 1, true), bottom: countRows(height - 1, -1, true) },
    black: { top: countRows(0, 1, false), bottom: countRows(height - 1, -1, false) },
  };
}

export async function startKindleDebug(jobId: number, root = "data/kindle-debug") {
  if (process.env.KINDLE_DEBUG_PAGES !== "1") return;
  try {
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, `job_${jobId}_`));
    logger.info(`Saving Kindle page diagnostics to ${dir}`);
    let savedBand = false;

    return async (page: number, png: Buffer, jpeg: Buffer, display: object) => {
      const before = await measureEdges(png);
      const after = await measureEdges(jpeg);
      const band = after.black.top > 0 || after.black.bottom > 0;
      const sample = page <= 5 || (band && !savedBand);
      const folder = path.join(dir, `page_${String(page).padStart(3, "0")}`);
      await fs.mkdir(folder);
      if (sample) {
        await fs.writeFile(path.join(folder, "canvas.png"), png);
        await fs.writeFile(path.join(folder, "output.jpg"), jpeg);
        if (band) savedBand = true;
      }
      await fs.writeFile(path.join(folder, "layout.json"),
        JSON.stringify({ page, display, before, after, sample }, null, 2));
    };
  } catch (err) {
    logger.warn({ err }, "Could not start Kindle page diagnostics");
  }
}
