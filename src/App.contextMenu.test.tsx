// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

/** jsdom 量不到视口：与分屏测试同款替身，把已渲染行全部给出来。 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const USERS = { rootId: "drive-c", segments: ["Users"] };
const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };

async function mount() {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function row(name: string): HTMLElement {
  const node = screen.getByText(name).closest('[role="option"]');
  if (!(node instanceof HTMLElement)) {
    throw new Error(`找不到行 ${name}`);
  }
  return node;
}

function listbox(index = 0): HTMLElement {
  const node = screen.getAllByRole("listbox")[index];
  if (!node) {
    throw new Error(`找不到列表 ${index}`);
  }
  return node;
}

function focused(): Element {
  const node = document.activeElement;
  if (!node) {
    throw new Error("没有聚焦元素");
  }
  return node;
}

function menuItem(id: string): HTMLElement {
  const node = screen.getByRole("menu").querySelector(`[data-context-action="${id}"]`);
  if (!(node instanceof HTMLElement)) {
    throw new Error(`找不到菜单项 ${id}`);
  }
  return node;
}

/**
 * Radix MenuItem 禁用时写 `data-disabled` / `aria-disabled`，不是原生 `disabled`
 * 属性（div 本来也不接受原生禁用态）。断言统一走可访问语义，不认实现字段。
 */
function menuItemDisabled(id: string): boolean {
  const node = menuItem(id);
  return (
    node.hasAttribute("disabled") ||
    node.getAttribute("aria-disabled") === "true" ||
    node.hasAttribute("data-disabled")
  );
}

function paneContainer(index: number): HTMLElement {
  const container = listbox(index).parentElement?.parentElement;
  if (!container) {
    throw new Error(`找不到分屏栏 ${index}`);
  }
  return container;
}

describe("全自绘右键菜单（票 #68）", () => {
  it("条目菜单绑定既有命令，快捷键提示齐全；多选禁用打开/重命名，未分屏禁用跨栏", async () => {
    await mount();

    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    expect(screen.getByRole("menu")).toBeDefined();
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem")).toHaveLength(10);
    expect(menuItemDisabled("open")).toBe(false);
    expect(within(menuItem("open")).getByText("Enter")).toBeDefined();
    expect(within(menuItem("copy")).getByText("Ctrl+C")).toBeDefined();
    // 票 #200 右键基础三项：复制路径带 Ctrl+Shift+C；属性与打开所在位置无键盘等价项。
    expect(within(menuItem("copyPath")).getByText("Ctrl+Shift+C")).toBeDefined();
    expect(menuItem("properties").textContent).toBe("属性");
    expect(menuItem("reveal").textContent).toBe("打开文件所在位置");
    expect(menuItemDisabled("properties")).toBe(false);
    expect(menuItemDisabled("reveal")).toBe(false);
    expect(within(menuItem("cut")).getByText("Ctrl+X")).toBeDefined();
    expect(within(menuItem("delete")).getByText("Del")).toBeDefined();
    expect(menuItem("delete").className).toContain("text-danger");
    expect(menuItemDisabled("copyToPane")).toBe(true);
    expect(menuItemDisabled("moveToPane")).toBe(true);

    fireEvent.keyDown(focused(), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    // Shift 扩选两行，再右键已选中的行：打开/重命名禁用，选区不变。
    // 票 #200：复制路径支持多选保持可用；属性与打开所在位置仅单选，禁用。
    fireEvent.keyDown(listbox(), { key: "Home" });
    fireEvent.keyDown(listbox(), { key: "ArrowDown", shiftKey: true });
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    expect(menuItemDisabled("open")).toBe(true);
    expect(menuItemDisabled("rename")).toBe(true);
    expect(menuItemDisabled("copyPath")).toBe(false);
    expect(menuItemDisabled("properties")).toBe(true);
    expect(menuItemDisabled("reveal")).toBe(true);
    expect(row("docs").getAttribute("aria-selected")).toBe("true");
    expect(row("a.txt").getAttribute("aria-selected")).toBe("true");
  });

  it("票 #200 三项接线：复制路径请求体无路径、属性只传单条目、打开所在位置导航到父目录并定位", async () => {
    const client = await mount();

    // 复制路径：请求只带逻辑目标 + 条目 id（§7），多选也一并带上。
    fireEvent.keyDown(listbox(), { key: "Home" });
    fireEvent.keyDown(listbox(), { key: "ArrowDown", shiftKey: true });
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(menuItem("copyPath"));
    await waitFor(() => expect(client.pathRequests).toHaveLength(1));
    const pathRequest = client.pathRequests[0];
    expect(pathRequest.source).toEqual(USERS);
    expect(pathRequest.entries.map((entry) => entry.id).sort()).toEqual(["dir-docs", "file-a"]);
    expect(JSON.stringify(pathRequest)).not.toContain("path");
    // 属性：多选时菜单禁用，不发请求。
    expect(client.propertiesRequests).toHaveLength(0);

    // 属性：单选时请求只带单条目（逻辑目标 + id/name）。
    fireEvent.keyDown(listbox(), { key: "Home" });
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(menuItem("properties"));
    await waitFor(() => expect(client.propertiesRequests).toHaveLength(1));
    expect(client.propertiesRequests[0]).toEqual({
      target: USERS,
      entry: { id: "file-a", name: "a.txt" },
    });

    // 打开所在位置：docs 页换成含 a.txt 的清单，进入 docs 后对 a.txt 执行。
    client.setDirectoryPage(DOCS, {
      entries: [
        {
          id: "file-a",
          name: "a.txt",
          kind: "file",
          sizeBytes: 1_024,
          modifiedAtMs: 1_796_025_600_000,
          label: null,
          isPlaceholder: false,
          isSymlink: false,
        },
        {
          id: "file-inside",
          name: "inside.txt",
          kind: "file",
          sizeBytes: 12,
          modifiedAtMs: 1_796_112_000_000,
          label: null,
          isPlaceholder: false,
          isSymlink: false,
        },
      ],
      total: 2,
      nextOffset: null,
      revision: "2211111111111111",
    });
    fireEvent.keyDown(listbox(), { key: "Home" });
    fireEvent.keyDown(listbox(), { key: "Enter" });
    await screen.findByText("共 2 项");
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(menuItem("reveal"));
    await screen.findByText("共 3 项");
    // 回到父目录 USERS，a.txt 被定位选中并滚动进视口。
    expect(row("a.txt").getAttribute("aria-selected")).toBe("true");
    expect(row("docs").getAttribute("aria-selected")).toBe("false");
  });

  it("右键未选中的行只选中它，右键已选中的行不改选区；空白处菜单按剪贴板状态禁用粘贴", async () => {
    const client = await mount();

    fireEvent.contextMenu(row("b.txt"), { clientX: 30, clientY: 90 });
    expect(row("b.txt").getAttribute("aria-selected")).toBe("true");
    expect(row("docs").getAttribute("aria-selected")).toBe("false");
    expect(row("a.txt").getAttribute("aria-selected")).toBe("false");
    fireEvent.keyDown(focused(), { key: "Escape" });

    fireEvent.keyDown(listbox(), { key: "Home" });
    fireEvent.keyDown(listbox(), { key: "ArrowDown", shiftKey: true });
    fireEvent.contextMenu(row("a.txt"), { clientX: 30, clientY: 90 });
    expect(row("docs").getAttribute("aria-selected")).toBe("true");
    expect(row("a.txt").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(focused(), { key: "Escape" });

    fireEvent.contextMenu(listbox(), { clientX: 10, clientY: 200 });
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem")).toHaveLength(3);
    expect(menuItemDisabled("paste")).toBe(true);
    expect(within(menuItem("refresh")).getByText("Ctrl+R")).toBeDefined();
    fireEvent.keyDown(focused(), { key: "Escape" });

    // Ctrl+C 后粘贴可用；点击后走既有 pasteIntoCurrent，不另写提交路径。
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "c", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    await screen.findByText("共 1 项");
    fireEvent.contextMenu(listbox(), { clientX: 10, clientY: 200 });
    expect(menuItemDisabled("paste")).toBe(false);
    fireEvent.click(menuItem("paste"));
    await waitFor(() => expect(client.operations).toHaveLength(1));
    expect(client.operations[0]?.kind).toBe("copy");
    expect(client.operations[0]?.source).toEqual(USERS);
  });

  it("Shift+F10 唤起 → 方向键 → Enter 执行；Esc 关闭后焦点回到原行", async () => {
    const user = userEvent.setup();
    const client = await mount();
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");

    fireEvent.keyDown(window, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeDefined();
    const restored = row("docs");
    expect(document.activeElement).toBe(menuItem("open"));

    // 菜单开着时方向键只归菜单，不驱动列表（全局守卫生效）。
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(menuItem("copy"));
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(listbox(), { clientX: 10, clientY: 200 });
    expect(menuItemDisabled("paste")).toBe(false);
    fireEvent.keyDown(focused(), { key: "Escape" });

    fireEvent.keyDown(window, { key: "ContextMenu" });
    expect(screen.getByRole("menu")).toBeDefined();
    fireEvent.keyDown(focused(), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(restored);
    expect(client.operations).toHaveLength(0);
  });

  it("非活动栏唤起先激活该栏，命令作用于该栏", async () => {
    const client = await mount();
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));

    // 第二栏先去 docs，再激活第一栏，确保右键确实发生在非活动栏。
    fireEvent.mouseDown(paneContainer(1));
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    await screen.findByText("共 1 项");
    fireEvent.mouseDown(paneContainer(0));

    const inactiveRow = row("inside.txt");
    expect(inactiveRow.closest("[data-pane-tab-id]")).toBe(listbox(1));
    fireEvent.contextMenu(inactiveRow, { clientX: 20, clientY: 40 });
    expect(listbox(1).getAttribute("data-pane-tab-id")).not.toBe(
      listbox(0).getAttribute("data-pane-tab-id"),
    );
    await waitFor(() => expect(listbox(1).querySelectorAll('[role="option"]')).toHaveLength(1));
    fireEvent.click(menuItem("copy"));

    // 命令作用于刚激活的 docs 栏：到 USERS 栏粘贴，请求源应是 docs。
    fireEvent.mouseDown(paneContainer(0));
    fireEvent.contextMenu(listbox(0), { clientX: 20, clientY: 40 });
    fireEvent.click(menuItem("paste"));
    await waitFor(() => expect(client.operations).toHaveLength(1));
    expect(client.operations[0]?.source).toEqual(DOCS);
  });

  it("10 万项目录右键可见行立即弹出，不触发额外分页加载；外部点击与滚动关闭菜单", async () => {
    const client = await mount();
    client.setLargeDirectory(USERS, 100_000);
    client.emitDirectoryChange({ changed: [USERS], degraded: [] });
    await waitFor(() => expect(screen.getByText(/共 100.{0,2}000 项/)).toBeDefined());
    const before = client.calls.length;

    fireEvent.contextMenu(row("条目-0.txt"), { clientX: 12, clientY: 34 });
    expect(screen.getByRole("menu")).toBeDefined();
    expect(client.calls.length).toBe(before);

    // Radix DismissableLayer 认指针事件（pointerdown）而不是旧的 mousedown，
    // 且外部交互的关闭会延后一拍派发。
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.contextMenu(row("条目-0.txt"), { clientX: 12, clientY: 34 });
    expect(screen.getByRole("menu")).toBeDefined();
    fireEvent.scroll(listbox());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("票 #120：外部工具按配置渲染，点击只传程序引用 + 逻辑标识，不带路径", async () => {
    const client = createBrowserStub();
    client.externalTools = [
      {
        programRef: "prog-19ab3c4d",
        displayName: "我的编辑器.exe",
        argTemplate: "--folder {dir} {file}",
      },
    ];
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    const menu = screen.getByRole("menu");
    await waitFor(() => expect(within(menu).getByText("我的编辑器.exe")).toBeDefined());

    // 用户自配显示名作为菜单文案；点击后只发逻辑请求。
    const action = menu.querySelector('[data-context-action="external:prog-19ab3c4d"]');
    expect(action).not.toBeNull();
    fireEvent.click(action!);

    expect(client.launchExternalToolRequests).toHaveLength(1);
    const request = client.launchExternalToolRequests[0];
    expect(request.programRef).toBe("prog-19ab3c4d");
    expect(request.target).toEqual(USERS);
    expect(request.entries).toHaveLength(1);
    expect(request.entries[0]?.name).toBe("a.txt");
    expect(typeof request.entries[0]?.id).toBe("string");
    // 红线：请求里不得出现完整路径或程序路径字段。
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("C:\\");
    expect(serialized).not.toContain("programPath");
  });

  it("票 #120：未配置外部工具时菜单不出现外部工具分组", async () => {
    await mount();
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    const menu = screen.getByRole("menu");
    expect(
      Array.from(menu.querySelectorAll("[data-context-action]")).some((node) =>
        node.getAttribute("data-context-action")?.startsWith("external:"),
      ),
    ).toBe(false);
  });
});
