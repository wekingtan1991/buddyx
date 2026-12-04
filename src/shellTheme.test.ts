import { describe, expect, it } from "vitest";

import appSource from "./App.tsx?raw";
import addressBarSource from "./components/AddressBar.tsx?raw";
import filterBoxSource from "./components/FilterBox.tsx?raw";
import languageSwitcherSource from "./components/LanguageSwitcher.tsx?raw";
import sidebarSource from "./components/Sidebar.tsx?raw";
import splitPanesSource from "./components/SplitPanes.tsx?raw";
import statusBarSource from "./components/StatusBar.tsx?raw";
import tabStripSource from "./components/TabStrip.tsx?raw";
import toolbarSource from "./components/Toolbar.tsx?raw";
import buttonSource from "./components/primitives/Button.tsx?raw";
import iconButtonSource from "./components/primitives/IconButton.tsx?raw";
import inputSource from "./components/primitives/Input.tsx?raw";

const shellSources: Record<string, string> = {
  "App.tsx": appSource,
  "TabStrip.tsx": tabStripSource,
  "Toolbar.tsx": toolbarSource,
  "AddressBar.tsx": addressBarSource,
  "FilterBox.tsx": filterBoxSource,
  "LanguageSwitcher.tsx": languageSwitcherSource,
  "Sidebar.tsx": sidebarSource,
  "SplitPanes.tsx": splitPanesSource,
  "StatusBar.tsx": statusBarSource,
};

const primitiveSources: Record<string, string> = {
  "Button.tsx": buttonSource,
  "IconButton.tsx": iconButtonSource,
  "Input.tsx": inputSource,
};

describe("外壳层暖纸令牌（票 #65）", () => {
  it("不写死小字号、正文倍率或颜色值", () => {
    for (const [path, source] of Object.entries(shellSources)) {
      expect(source, path).not.toMatch(/text-\[(?:10|11)px\]/);
      expect(source, path).not.toMatch(/\btext-xs\b/);
      expect(source, path).not.toMatch(/\btext-sm\b/);
      expect(source, path).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });

  it("交互基元的键盘焦点环走实色令牌并遵守 reduced-motion", () => {
    for (const [path, source] of Object.entries(primitiveSources)) {
      expect(source, path).toContain("focus-visible:ring-accent-strong");
      expect(source, path).toContain("motion-reduce:transition-none");
    }
  });
});
