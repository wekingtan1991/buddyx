// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import { ContextMenu, type ContextMenuRequest } from "./ContextMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const REQUEST: ContextMenuRequest = {
  kind: "row",
  tabId: "tab-1",
  index: 0,
  x: 1_000,
  y: 900,
  restoreFocus: null,
};

describe("右键菜单定位（票 #68）", () => {
  it("按实测尺寸贴边翻转，不写死菜单宽高", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 232,
      height: 286,
      left: 0,
      top: 0,
      right: 232,
      bottom: 286,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    render(
      <ContextMenu
        request={REQUEST}
        actions={[{ id: "open", labelKey: "browser.contextMenu.open", shortcut: "Enter" }]}
        onAction={() => undefined}
        onClose={() => undefined}
      />,
    );

    const container = document.querySelector<HTMLElement>('[data-context-menu="row"]');
    expect(container?.style.left).toBe(`${window.innerWidth - 232 - 8}px`);
    expect(container?.style.top).toBe(`${window.innerHeight - 286 - 8}px`);
  });
});
