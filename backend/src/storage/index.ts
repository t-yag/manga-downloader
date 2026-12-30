import fs from "fs/promises";
import path from "path";
import archiver from "archiver";
import { createWriteStream } from "fs";
import { getSettingValue } from "../api/routes/settings.js";
import { logger } from "../logger.js";
import { renderTemplate, type TemplateVars } from "./template.js";
import { createPageFilenameFormatter } from "./page-template.js";

const log = logger.child({ module: "Storage" });

const DEFAULT_PATH_TEMPLATE =
  "{title}/\\[{author}\\] {title} 第{volume:2}{unit_ja}[ - ({tags})]";

interface PathTemplateVars {
  plugin: string;
  title: string;
  volume: number;
  /** "vol" (default) or "ep" */
  unit?: string;
  author?: string;
  tags?: string[];
}

function sanitize(value: string): string {
  return value
    .replace(/[<>:"\/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .substring(0, 100);
}

/**
 * Resolve the output path from a template string.
 *
 * Template syntax:
 *   {var}    — variable expansion
 *   {var:N}  — zero-padded numeric variable
 *   [ ... ]  — optional block (omitted if all variables inside are empty)
 *   \\{ \\} \\[ \\] \\\\ — literal characters
 *
 * Available variables:
 *   plugin, title, volume, unit, unit_ja, author, tags, tags_comma
 */
export function resolveOutputPath(vars: PathTemplateVars): {
  outputDir: string;
  zipPath: string;
} {
  const basePath =
    getSettingValue<string>("download.basePath") ??
    path.join(process.cwd(), "data", "downloads");

  const template =
    getSettingValue<string>("download.pathTemplate") ?? DEFAULT_PATH_TEMPLATE;

  const sanitizedTags = (vars.tags ?? []).map(sanitize);
  const tagsStr = sanitizedTags.join(" ");
  const tagsCommaStr = sanitizedTags.join(",");

  const unitStr = vars.unit ?? "vol";
  const unitJaMap: Record<string, string> = { vol: "巻", ep: "話" };
  const unitJaStr = unitJaMap[unitStr] ?? unitStr;

  let author = vars.author;
  if (author && vars.plugin === "kindle" && getSettingValue<boolean>("download.removeKindleAuthorRoles") === true) {
    author = author.replace(
      /\s*[(（]\s*(?:著|著者|その他|原作|原案|作画|漫画|マンガ|イラスト|キャラクター原案|絵|文|編|編集|監修|訳|翻訳|企画・原案|脚本)\s*[)）](?=\s*(?:[,、，]|$))/g,
      "",
    );
  }

  if (author && vars.plugin === "kindle" && getSettingValue<boolean>("download.removeKindleAuthorSpaces") === true) {
    // Keep spaces after author separators and before parenthesized roles.
    author = author.replace(/([\p{L}\p{N}])[ 　]+(?=[\p{L}\p{N}])/gu, "$1");
  }

  const templateVars: TemplateVars = {
    plugin: sanitize(vars.plugin),
    title: sanitize(vars.title),
    volume: vars.volume,
    unit: unitStr,
    unit_ja: unitJaStr,
    author: author ? sanitize(author) : undefined,
    tags: tagsStr || undefined,
    tags_comma: tagsCommaStr || undefined,
  };

  let resolved = renderTemplate(template, templateVars);

  // Clean up trailing separators from empty variables
  resolved = resolved.replace(/[\s\-_]+$/g, "").replace(/\/[\s\-_]+\//g, "/");

  const fullPath = path.resolve(basePath, resolved);
  const dirName = path.dirname(fullPath);
  const baseName = path.basename(fullPath);

  return {
    outputDir: fullPath,
    zipPath: path.join(dirName, `${baseName}.zip`),
  };
}

/**
 * Ensure directory exists.
 */
export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

async function resolvePageEntryNames(outputDir: string): Promise<Map<string, string>> {
  const format = createPageFilenameFormatter(getSettingValue("download.pageFilenameTemplate"));
  if (!format) throw new Error("Invalid page filename template");

  const entries = await fs.readdir(outputDir, { withFileTypes: true });
  // Current downloaders stage pages as page_001.ext or 0001.jpg.
  const pages = entries.flatMap((entry) => {
    const extension = path.extname(entry.name);
    const stem = path.basename(entry.name, extension);
    const match = entry.isFile() && extension && /^(?:page_)?([0-9]+)$/.exec(stem);
    return match ? [{ name: entry.name, page: Number(match[1]), extension }] : [];
  }).sort((a, b) => a.page - b.page);

  const pageNames = new Map(pages.map(({ name, extension }, index) => [name, `${format(index + 1)}${extension}`]));
  const archiveNames = new Set<string>();
  for (const entry of entries) {
    const name = pageNames.get(entry.name) ?? entry.name;
    if (archiveNames.has(name)) throw new Error(`Duplicate ZIP entry name: ${name}`);
    archiveNames.add(name);
  }
  return pageNames;
}

/** Zip a directory of page images and return the archive size in bytes. */
export async function zipAndCleanup(outputDir: string, zipPath: string): Promise<number> {
  const pageNames = await resolvePageEntryNames(outputDir);
  await fs.mkdir(path.dirname(zipPath), { recursive: true });

  const fileSize = await new Promise<number>((resolve, reject) => {
    const output = createWriteStream(zipPath);
    const archive = archiver("zip", { zlib: { level: 0 } }); // store only, images are already compressed

    output.on("close", () => resolve(archive.pointer()));
    output.on("error", reject);
    archive.on("error", reject);

    archive.pipe(output);
    archive.directory(outputDir, false, (entry) => {
      entry.name = pageNames.get(entry.name) ?? entry.name;
      return entry;
    });
    archive.finalize().catch(reject);
  });

  // Remove the source directory
  await fs.rm(outputDir, { recursive: true, force: true });
  log.info(`Created zip: ${zipPath} (${(fileSize / 1024 / 1024).toFixed(1)} MB)`);

  return fileSize;
}

/**
 * Remove a previous download file and clean up empty parent directories
 * up to (but not including) basePath.
 */
export async function removeOldDownload(filePath: string): Promise<void> {
  const basePath = path.resolve(
    getSettingValue<string>("download.basePath") ??
      path.join(process.cwd(), "data", "downloads")
  );

  try {
    const stat = await fs.stat(filePath);
    if (stat.isFile()) {
      await fs.rm(filePath);
      log.info(`Removed old download: ${filePath}`);
    } else if (stat.isDirectory()) {
      await fs.rm(filePath, { recursive: true, force: true });
      log.info(`Removed old download dir: ${filePath}`);
    }
  } catch {
    return; // file doesn't exist, nothing to do
  }

  // Walk up and remove empty parent directories
  let dir = path.dirname(filePath);
  while (dir.length > basePath.length && dir.startsWith(basePath)) {
    try {
      const entries = await fs.readdir(dir);
      if (entries.length > 0) break;
      await fs.rmdir(dir);
      log.info(`Removed empty directory: ${dir}`);
      dir = path.dirname(dir);
    } catch {
      break;
    }
  }
}

/**
 * Get total size of files in a directory.
 */
export async function getDirSize(dirPath: string): Promise<number> {
  try {
    const entries = await fs.readdir(dirPath);
    let total = 0;
    for (const entry of entries) {
      const stat = await fs.stat(path.join(dirPath, entry));
      if (stat.isFile()) total += stat.size;
    }
    return total;
  } catch {
    return 0;
  }
}
