import { describe, expect, it } from "vitest";

import snapshot from "../../tools/design/tokens.generated.json";

// 单一暗色：快照只保留 dark 一组令牌，暖纸 light 组随旧主题一起删除（票 #241）。
const TOKENS = snapshot.dark;

type Rgb = [number, number, number];

interface ParsedColor {
  rgb: Rgb;
  alpha: number;
}

/**
 * #5e6ad2 仅作填充；#828fff 才是链接/焦点环色。
 * 故不把「白字压在 #828fff 上」列为配对——那是焦点环，不是实底按钮。
 */
const PAIRS = [
  ["--color-text", "--color-surface"],
  ["--color-text", "--color-surface-2"],
  ["--color-text", "--color-surface-3"],
  ["--color-text", "--color-sidebar"],
  ["--color-text", "--color-selection"],
  ["--color-text-muted", "--color-surface"],
  ["--color-text-muted", "--color-surface-2"],
  ["--color-text-muted", "--color-surface-3"],
  ["--color-text-muted", "--color-sidebar"],
  ["--color-text-muted", "--color-selection"],
  ["--color-text-muted", "--color-accent-soft"],
  ["--color-text-meta", "--color-surface"],
  ["--color-text-meta", "--color-surface-2"],
  ["--color-text-meta", "--color-surface-3"],
  ["--color-accent-strong", "--color-selection"],
  ["--color-accent-strong", "--color-accent-soft"],
  ["--color-on-accent", "--color-accent"],
  ["--color-danger", "--color-danger-soft"],
  ["--color-success", "--color-success-soft"],
  ["--color-warning", "--color-warning-soft"],
] as const;

function parseColor(value: string): ParsedColor {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex?.[1]) {
    const packed = Number.parseInt(hex[1], 16);
    return {
      rgb: [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255],
      alpha: 1,
    };
  }
  const rgba =
    /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(
      value.trim(),
    );
  if (rgba?.[1] && rgba[2] && rgba[3]) {
    return {
      rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])],
      alpha: rgba[4] === undefined ? 1 : Number(rgba[4]),
    };
  }
  throw new Error(`无法解析颜色：${value}`);
}

/** rgba 令牌按设计稿承载面（surface）合成实色后再算对比度。 */
function composite(foreground: ParsedColor, background: Rgb): Rgb {
  const alpha = foreground.alpha;
  return [
    Math.round(foreground.rgb[0] * alpha + background[0] * (1 - alpha)),
    Math.round(foreground.rgb[1] * alpha + background[1] * (1 - alpha)),
    Math.round(foreground.rgb[2] * alpha + background[2] * (1 - alpha)),
  ];
}

function luminance(rgb: Rgb): number {
  const linear = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground: string, background: string): number {
  const surface = parseColor(TOKENS["--color-surface"]).rgb;
  const effectiveBg = composite(parseColor(background), surface);
  const effectiveFg = composite(parseColor(foreground), effectiveBg);
  const a = luminance(effectiveFg);
  const b = luminance(effectiveBg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("Linear 暗色令牌可读性", () => {
  it.each(PAIRS)("%s 压在 %s 上达到 AA 正文线", (foregroundKey, backgroundKey) => {
    const foreground = TOKENS[foregroundKey];
    const background = TOKENS[backgroundKey];
    if (!foreground || !background) {
      throw new Error(`缺少令牌 ${foregroundKey} / ${backgroundKey}`);
    }
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
  });

  it("#5e6ad2 仅作填充：暗底上不足 AA 正文线，禁作正文/链接", () => {
    expect(contrast(TOKENS["--color-accent"], TOKENS["--color-surface"])).toBeLessThan(4.5);
  });
});
