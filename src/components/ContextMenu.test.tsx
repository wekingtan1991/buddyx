// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import "../i18n";
import { ContextMenu, type ContextMenuAction, type ContextMenuRequest } from "./ContextMenu";

afterEach(cleanup);

const REQUEST: ContextMenuRequest = {
  kind: "row",
  tabId: "tab-1",
  index: 0,
  x: 1_000,
  y: 900,
  restoreFocus: null,
};

const ACTIONS: ContextMenuAction[] = [
  { id: "open", labelKey: "browser.contextMenu.open", shortcut: "Enter" },
  { id: "copy", labelKey: "browser.contextMenu.copy", shortcut: "Ctrl+C" },
  { id: "copyToPane", labelKey: "browser.contextMenu.copyToPane", disabled: true },
  { id: "delete", labelKey: "browser.contextMenu.delete", shortcut: "Del", danger: true },
];

/** 菜单由 App 以「有 request 才挂载」的方式驱动；这里照同样的开关心智建模。 */
function Harness({ request, children }: { request: ContextMenuRequest; children?: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      {children}
      {open ? (
        <ContextMenu
          request={request}
          actions={ACTIONS}
          onAction={() => undefined}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

describe("右键菜单（票 #68 / #231-3）", () => {
  it("菜单 portal 到 body，不被列表的 overflow 容器裁剪", async () => {
    const { container } = render(
      <div style={{ overflow: "hidden", height: 10 }}>
        <Harness request={REQUEST} />
      </div>,
    );

    const menu = await screen.findByRole("menu");
    expect(container.contains(menu)).toBe(false);
    // Radix popper 把内容包一层定位器，定位器直接挂在 body 上（portal 的目标）。
    expect(menu.closest("[data-radix-popper-content-wrapper]")?.parentElement).toBe(document.body);

    // 锚点仍按请求的逻辑坐标落位，贴边翻转交给 Radix（jsdom 量不到布局）。
    const anchor = container.querySelector<HTMLElement>('[data-context-menu="row"]');
    expect(anchor?.style.left).toBe("1000px");
    expect(anchor?.style.top).toBe("900px");
  });

  it("打开聚焦首个可用项，Esc 关闭并把焦点还给触发元素", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "原行";
    document.body.appendChild(trigger);
    trigger.focus();

    render(<Harness request={{ ...REQUEST, restoreFocus: trigger }} />);

    const menu = await screen.findByRole("menu");
    const first = within(menu).getByRole("menuitem", { name: /打开/ });
    await waitFor(() => expect(document.activeElement).toBe(first));

    fireEvent.keyDown(first, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
