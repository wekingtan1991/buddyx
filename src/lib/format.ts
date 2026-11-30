/** 展示层格式化：只做「显示成什么」，不参与任何排序或路径判断。 */

const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

const countFormatters = new Map<string, Intl.NumberFormat>();
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const sizeFormatters = new Map<string, Intl.NumberFormat>();

function countFormatter(locale: string): Intl.NumberFormat {
  let formatter = countFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    countFormatters.set(locale, formatter);
  }
  return formatter;
}

function dateFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    dateFormatters.set(locale, formatter);
  }
  return formatter;
}

function sizeFormatter(locale: string): Intl.NumberFormat {
  let formatter = sizeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    sizeFormatters.set(locale, formatter);
  }
  return formatter;
}

/** 千分位计数，例如 100,000。 */
export function formatCount(value: number, locale: string): string {
  return countFormatter(locale).format(value);
}

/** 修改时间；缺失时显示占位符。 */
export function formatModified(modifiedAtMs: number | null, locale: string): string {
  if (modifiedAtMs === null) {
    return "—";
  }
  const date = new Date(modifiedAtMs);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return dateFormatter(locale).format(date);
}

/** 文件大小；目录（null）显示空串。 */
export function formatSize(sizeBytes: number | null, locale: string): string {
  if (sizeBytes === null) {
    return "";
  }
  if (sizeBytes < 1024) {
    return `${sizeFormatter(locale).format(sizeBytes)} B`;
  }

  let value = sizeBytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return `${sizeFormatter(locale).format(value)} ${SIZE_UNITS[unit]}`;
}

/** 取扩展名（不含点）；`.gitignore` 这类点开头文件按无扩展名处理。 */
export function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) {
    return "";
  }
  return name.slice(index + 1);
}
