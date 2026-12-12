import { describe, expect, it, vi } from "vitest";

import { preventWebViewReloadKeys } from "./webViewKeys";

function keyEvent(init: { key: string; ctrlKey?: boolean; altKey?: boolean }) {
  return {
    key: init.key,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    preventDefault: vi.fn(),
  };
}

describe("WebView2 保留键拦截（票 #144）", () => {
  it("拦下 F5 与 Ctrl+R 两颗重载键", () => {
    for (const event of [
      keyEvent({ key: "F5" }),
      keyEvent({ key: "r", ctrlKey: true }),
      keyEvent({ key: "R", ctrlKey: true }),
    ]) {
      expect(preventWebViewReloadKeys(event)).toBe(true);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
    }
  });

  it("拦下 Alt+←/→ 两颗历史键，不碰 Alt+↑", () => {
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      const event = keyEvent({ key, altKey: true });
      expect(preventWebViewReloadKeys(event)).toBe(true);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(preventWebViewReloadKeys(keyEvent({ key: "ArrowUp", altKey: true }))).toBe(false);
  });

  it("放行打字、Esc、Enter、无修饰方向键与 Ctrl+F", () => {
    for (const key of ["a", "Escape", "Enter", "ArrowLeft", "ArrowRight", "F6"]) {
      expect(preventWebViewReloadKeys(keyEvent({ key }))).toBe(false);
    }
    expect(preventWebViewReloadKeys(keyEvent({ key: "f", ctrlKey: true }))).toBe(false);
    // Ctrl+Alt+R 不是 WebView2 的重载键位（与全局 handler 的
    // `ctrlKey && !altKey` 口径一致），放行。
    expect(preventWebViewReloadKeys(keyEvent({ key: "r", ctrlKey: true, altKey: true }))).toBe(
      false,
    );
  });
});
