export const DEFAULT_PAGE_FILENAME_TEMPLATE = "{page:3}";

const PAGE_FILENAME_TEMPLATE_PATTERN = /^([^{}<>:"/\\|?*\x00-\x1f]*)\{page(?::([1-9][0-9]?))?\}([^{}<>:"/\\|?*\x00-\x1f]*)$/;

export function createPageFilenameFormatter(template: unknown): ((page: number) => string) | null {
  if (typeof template !== "string") return null;

  const match = PAGE_FILENAME_TEMPLATE_PATTERN.exec(template);
  if (!match) return null;

  const [, prefix, width, suffix] = match;
  const format = (page: number) => `${prefix}${String(page).padStart(Number(width ?? 1), "0")}${suffix}`;
  return Buffer.byteLength(format(Number.MAX_SAFE_INTEGER)) <= 240 ? format : null;
}
