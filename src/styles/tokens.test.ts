import { describe, expect, it } from "vitest";

import snapshot from "../../tools/design/tokens.generated.json";

const LIGHT_TOKENS = snapshot.light;
const DARK_TOKENS = snapshot.dark;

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
  ["--color-accent-strong", "--color-selection"],
  ["--color-accent-strong", "--color-accent-soft"],
  ["--color-on-accent", "--color-accent"],
  ["--color-on-accent", "--color-accent-strong"],
  ["--color-danger", "--color-danger-soft"],
  ["--color-success", "--color-success-soft"],
  ["--color-warning", "--color-warning-soft"],
] as const;

function luminance(hex: string): number {
  const channels = hex
    .replace("#", "")
    .match(/../g)
    ?.map((part) => parseInt(part, 16) / 255);
  if (channels?.length !== 3) {
    throw new Error(`无法解析颜色：${hex}`);
  }
  const linear = channels.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("暖纸令牌可读性", () => {
  it.each([
    ["浅色", LIGHT_TOKENS],
    ["深色", DARK_TOKENS],
  ])("%s 模式下全部前景/背景对达到 AA 正文线", (_mode, tokens) => {
    for (const [foregroundKey, backgroundKey] of PAIRS) {
      const foreground = tokens[foregroundKey];
      const background = tokens[backgroundKey];
      if (!foreground || !background) {
        throw new Error(`缺少令牌 ${foregroundKey} / ${backgroundKey}`);
      }
      expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
