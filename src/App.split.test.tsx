// @vitest-environment jsdom
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { areEntryIconsEnabled } from "./features/browser/entryIconPreference";
import { createBrowserStub, targetKey } from "./test/browserStub";

/**
 * jsdom 没有布局：虚拟列表量不到视口高度就不会渲染任何行，分屏两栏的
 * 行级交互（拖拽、选区）也就无从断言。与 App.rename.test 同一策略——
 * 把虚拟器换成「全部渲染」的替身，只绕过测量，不改被测行为。
 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () => Array.from({ length: count }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

afterEach(async () => {
  cleanup();
  delete window.__BUDDYX_NO_ENTRY_ICONS__;
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

async function mount() {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function panes() {
  return screen.getAllByRole("listbox");
}

function closeButtons() {
  // query 版本：退出分屏后栏头 ✕ 消失，getAllByRole 会直接抛错。
  return screen.queryAllByRole("button", { name: "关闭该标签（栏随之消失）" });
}

/** 等到 n 栏都渲染出行（克隆栏首页异步加载）。 */
async function waitPanesLoaded(count: number) {
  await waitFor(() => {
    expect(screen.getAllByText("a.txt")).toHaveLength(count);
  });
}

function paneContainer(index: number) {
  const listbox = panes()[index];
  if (!listbox) {
    throw new Error(`分屏栏 ${index} 不存在`);
  }
  // listbox 在 FileList section 里，section 的父级是分屏栏容器（拖放目标）。
  const container = listbox.parentElement?.parentElement;
  if (!container) {
    throw new Error("找不到分屏栏容器");
  }
  return container;
}

/** 指定栏里的行元素：行文本 → 最近的 [role="option"]（虚拟列表替身全量渲染）。 */
function row(name: string, paneIndex = 0) {
  // 同名文本会出现在面包屑/侧栏快捷入口里：只认行内的，再按栏序取。
  const rows = screen
    .getAllByText(name)
    .map((text) => text.closest('[role="option"]'))
    .filter((candidate): candidate is HTMLElement => candidate !== null);
  const target = rows[paneIndex];
  if (!target) {
    throw new Error(`找不到 ${name} 的行元素（栏 ${paneIndex}）`);
  }
  return target;
}

/**
 * 真实指针序列完成一次跨栏拖拽（票 #203 D 路线）：行上按下 → 位移过阈值
 * 进入拖拽 → 指针进入目的栏 → 松手。jsdom 31 自带 PointerEvent，修饰键
 * 随事件携带，与真机输入同一链路。
 */
function dragRowToPane(options: {
  name: string;
  fromPane?: number;
  toPane: number;
  modifiers?: { ctrlKey?: boolean; shiftKey?: boolean };
}) {
  const from = options.fromPane ?? 0;
  const startRow = row(options.name, from);
  fireEvent.pointerDown(startRow, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  // 位移 20px > 阈值 6px：进入拖拽态。
  fireEvent.pointerMove(document, { clientX: 30, clientY: 11, pointerId: 1 });
  fireEvent.pointerEnter(paneContainer(options.toPane));
  fireEvent.pointerUp(document, {
    clientX: 30,
    clientY: 11,
    pointerId: 1,
    ctrlKey: options.modifiers?.ctrlKey ?? false,
    shiftKey: options.modifiers?.shiftKey ?? false,
  });
}

/** 让 probe/提交这类 promise 链跑完，再断言「什么都没发生」。 */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const USERS = { rootId: "drive-c", segments: ["Users"] };
const USERS_DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };

/** 连续 Tab 直到条件成立：全程用真实焦点移动，不直接改 DOM 焦点。 */
async function tabUntil(user: ReturnType<typeof userEvent.setup>, predicate: () => boolean) {
  for (let step = 0; step < 60; step += 1) {
    await user.tab();
    if (predicate()) {
      return;
    }
  }
  throw new Error("Tab 循环内未到达目标焦点");
}

async function tabToPaneList(user: ReturnType<typeof userEvent.setup>, index: number) {
  await tabUntil(user, () => document.activeElement === panes()[index]);
}

describe("分屏与跨栏操作", () => {
  it("Ctrl+\\ 进入分屏：单标签克隆成两栏并平铺，再按一次退出", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    // 克隆栏的首页是异步加载的：等两栏都渲染出行再断言。
    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));
    expect(panes()).toHaveLength(2);
    expect(closeButtons()).toHaveLength(2);
    // 分屏态标签条隐藏：标签身份由栏头表达。
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    const toggle = screen.getByRole("button", { name: /分屏开关/ });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(panes()).toHaveLength(1);
    expect(closeButtons()).toHaveLength(0);
  });

  it("分屏态不渲染标签条；退出分屏后全部标签按顺序回到标签条", async () => {
    await mount();

    // 三个标签，都在同一目录起步。
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(3));

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(3);
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(panes()).toHaveLength(1);
    const stacked = screen.getAllByRole("tab");
    expect(stacked).toHaveLength(3);
    expect(stacked[0]?.textContent).toContain("Users");
    expect(stacked[2]?.textContent).toContain("Users");
  });

  it("栏头 ✕ 关闭该标签，栏随之消失；只剩一栏即退出分屏", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));

    fireEvent.click(closeButtons()[1]);
    // 栏随标签一起消失，分屏随之退出：剩下的标签回到标签条，栏头 ✕ 不再存在。
    expect(panes()).toHaveLength(1);
    expect(closeButtons()).toHaveLength(0);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("在非活动栏的栏头 ✕ 上按下不会先激活该栏（票 #235 第 9 条）", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    expect(closeButtons()).toHaveLength(2);

    // 初始第一栏活动、第二栏非活动；活动栏容器带 border-accent。
    expect(paneContainer(0).className).toContain("border-accent");
    expect(paneContainer(1).className).not.toContain("border-accent");

    // 只在第二栏的 ✕ 上按下（不 click，避免真的关闭），mousedown 不应冒泡激活它。
    fireEvent.mouseDown(closeButtons()[1]);

    expect(paneContainer(1).className).not.toContain("border-accent");
    expect(paneContainer(0).className).toContain("border-accent");
  });

  it("点击切换活动栏：地址栏面包屑随之指向活动栏目录", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));

    // 激活第二栏，在其中进入 docs。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(await screen.findByText("inside.txt")).toBeDefined();

    // 活动栏（第二栏）驱动地址栏：面包屑末级是 docs。
    const crumbs = screen.getAllByText("docs");
    expect(crumbs.some((crumb) => crumb.getAttribute("aria-current") === "location")).toBe(true);
    // 第一栏仍在 Users，没有被活动栏的导航带走。
    expect(screen.getByText("b.txt")).toBeDefined();
  });

  it("纯键盘 Tab 进入第二栏：该栏成为活动栏，地址栏随动（#137）", async () => {
    const user = userEvent.setup();
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    // 先纯键盘把第二栏切到 docs，给地址栏随动一个可辨识的目标。
    await tabToPaneList(user, 1);
    await user.keyboard("{ArrowDown}{Enter}");
    await screen.findByText("inside.txt");

    // 回到第一栏，再用 Tab 进入第二栏。
    await tabToPaneList(user, 0);
    expect(screen.getByText(/第 1 栏 · 活动栏/)).toBeDefined();

    await tabUntil(user, () => paneContainer(1).contains(document.activeElement));
    expect(screen.getByText(/第 2 栏 · 活动栏/)).toBeDefined();
    await tabToPaneList(user, 1);
    expect(document.activeElement).toBe(panes()[1]);

    const crumbs = screen.getAllByText("docs");
    expect(crumbs.some((crumb) => crumb.getAttribute("aria-current") === "location")).toBe(true);
  });

  it("分屏下 Del 只作用于焦点所在栏（#137）", async () => {
    const user = userEvent.setup();
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    // 第二栏先进 docs，作为与第一栏不同的删除目标。
    await tabToPaneList(user, 1);
    await user.keyboard("{ArrowDown}{Enter}");
    await screen.findByText("inside.txt");

    // 第一栏选中 a.txt；第二栏稍后选中 inside.txt，最后焦点落在第二栏。
    await tabToPaneList(user, 0);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    await tabUntil(user, () => paneContainer(1).contains(document.activeElement));
    expect(screen.getByText(/第 2 栏 · 活动栏/)).toBeDefined();
    await tabToPaneList(user, 1);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(panes()[1]);

    await user.keyboard("{Delete}");
    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });
    const request = client.deletions[0];
    expect(request?.target).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(request?.entries).toEqual([{ id: "file-inside", name: "inside.txt" }]);
    expect(request?.entries.some((entry) => entry.id === "file-a")).toBe(false);
  });

  it("两栏各自拉取分页：请求按栏的目标分别发出", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    await waitFor(() => {
      const requested = client.calls.map((request) =>
        targetKey(request.target.rootId, request.target.segments),
      );
      expect(requested).toContain(targetKey("drive-c", ["Users"]));
      expect(requested).toContain(targetKey("drive-c", ["Users", "docs"]));
    });
  });

  it("两栏选中集互不串扰，状态栏显示活动栏的选中数", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    // 第一栏选一行。
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    // 第二栏里 Ctrl+A 全选，活动栏切换后状态栏跟随第二栏。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(screen.getByText("已选中 3 项")).toBeDefined();

    // 回到第一栏：它仍记得自己的选区。
    fireEvent.mouseDown(panes()[0]);
    expect(screen.getByText("已选中 1 项")).toBeDefined();
  });

  it("F5 把活动栏选区复制到对栏，F6 移动到对栏", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    // 第二栏进入 docs 并选中 inside.txt。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");
    fireEvent.keyDown(window, { key: "ArrowDown" });

    // 回到第一栏（C:\Users），选中 a.txt 后 F5 复制到第二栏（docs）。
    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F5" });

    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const copy = client.operations[0];
    expect(copy?.kind).toBe("copy");
    expect(copy?.source).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(copy?.destination).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(copy?.entries).toEqual([{ id: "file-a", name: "a.txt" }]);

    // 活动栏切回第二栏（docs，仍选中 inside.txt），F6 移动到第一栏（Users）。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "F6" });
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });
    const move = client.operations[1];
    expect(move?.kind).toBe("move");
    expect(move?.source).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(move?.destination).toEqual({ rootId: "drive-c", segments: ["Users"] });
  });

  it("地址栏编辑态按 F5/F6：拦下默认行为，但不搬运选区（票 #63）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    // 对栏先换到别的目录：旧实现会在这里真的发起复制/移动，而不是被「同目录」挡掉。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    fireEvent.keyDown(window, { key: "l", ctrlKey: true });
    const input = await screen.findByRole("textbox", { name: "编辑地址（Ctrl+L）" });

    const f5 = createEvent.keyDown(input, { key: "F5" });
    fireEvent(input, f5);
    const f6 = createEvent.keyDown(input, { key: "F6" });
    fireEvent(input, f6);

    await flush();
    // F5 是 Windows 用户的「刷新」肌肉记忆：拦截默认行为，但不搬文件。
    expect(f5.defaultPrevented).toBe(true);
    expect(f6.defaultPrevented).toBe(true);
    expect(client.operations).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("焦点在语言下拉框时 F5/F6 不搬文件（票 #63）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });

    fireEvent.keyDown(screen.getByLabelText("界面语言"), { key: "F5" });
    fireEvent.keyDown(screen.getByLabelText("界面语言"), { key: "F6" });

    await flush();
    expect(client.operations).toHaveLength(0);
  });

  it("分屏下焦点在过滤框时 F5 不搬文件（单栏用例的分屏版本）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const box = screen.getByRole("searchbox");
    fireEvent.keyDown(box, { key: "F5" });

    await flush();
    expect(client.operations).toHaveLength(0);
  });

  it("指针拖拽跨栏：同卷默认移动，Ctrl+拖拽复制（票 #203 D 路线）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    // 同卷（drive-c → drive-c）无修饰键 = 移动（#207 规则 1）。
    dragRowToPane({ name: "a.txt", toPane: 1 });
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    expect(client.operations[0]?.kind).toBe("move");
    expect(client.operations[0]?.source).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(client.operations[0]?.destination).toEqual({
      rootId: "drive-c",
      segments: ["Users", "docs"],
    });
    expect(client.operations[0]?.entries).toEqual([{ id: "file-a", name: "a.txt" }]);

    // Ctrl 强制复制，同卷也不例外（#207 规则 2）。
    dragRowToPane({ name: "a.txt", toPane: 1, modifiers: { ctrlKey: true } });
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });
    expect(client.operations[1]?.kind).toBe("copy");
  });

  it("指针拖拽跨卷：默认复制，Shift+拖拽强制移动（票 #207 规则 1/2）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    // 第二栏切到 UNC 共享（不同卷根）。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "l", ctrlKey: true });
    const input = await screen.findByRole("textbox", { name: "编辑地址（Ctrl+L）" });
    fireEvent.change(input, { target: { value: "\\\\nas\\share" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("archive");

    // 跨卷无修饰键 = 复制。
    dragRowToPane({ name: "a.txt", toPane: 1 });
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    expect(client.operations[0]?.kind).toBe("copy");
    expect(client.operations[0]?.destination?.rootId).toBe("unc-fixture");

    // Shift 强制移动，跨卷也不例外。
    dragRowToPane({ name: "a.txt", toPane: 1, modifiers: { shiftKey: true } });
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });
    expect(client.operations[1]?.kind).toBe("move");
  });

  it("拖拽态自绘反馈：拖影跟随、落点栏高亮、光标随修饰键变化（票 #208）", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    const startRow = row("a.txt");
    fireEvent.pointerDown(startRow, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 30, clientY: 11, pointerId: 1 });

    // 拖拽态：拖影可见。
    expect(document.querySelector('[data-pane-drag-ghost="true"]')).not.toBeNull();
    expect(screen.getByText("1 个项目")).toBeDefined();

    // 悬停目的栏：高亮 + 同卷默认移动光标。
    fireEvent.pointerEnter(paneContainer(1));
    expect(paneContainer(1).className).toContain("ring-1");
    expect(paneContainer(1).className).toContain("cursor-move");

    // Ctrl 按住（下一次 pointermove 携带）：光标切复制。
    fireEvent.pointerMove(document, {
      clientX: 30,
      clientY: 12,
      pointerId: 1,
      ctrlKey: true,
    });
    expect(paneContainer(1).className).toContain("cursor-copy");

    // 悬停回自己栏：禁止光标、不高亮。
    fireEvent.pointerLeave(paneContainer(1));
    fireEvent.pointerEnter(paneContainer(0));
    expect(paneContainer(0).className).toContain("cursor-not-allowed");
    expect(paneContainer(0).className).not.toContain("ring-1");

    fireEvent.pointerUp(document, { clientX: 30, clientY: 12, pointerId: 1 });
    expect(document.querySelector('[data-pane-drag-ghost="true"]')).toBeNull();
  });

  it("拖回自己栏静默忽略，不产生任何操作（票 #207）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    dragRowToPane({ name: "a.txt", toPane: 0 });
    await flush();
    expect(client.operations).toHaveLength(0);
  });

  it("拖到自身子目录被拒：可见错误，不提交（票 #207）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    // 第一栏的 docs 目录条目拖向正显示 C:\Users\docs 的第二栏：目的目录在
    // 被拖条目自己的子树里 → 前端即时拒绝（后端物理防线兜底 junction）。
    dragRowToPane({ name: "docs", toPane: 1 });
    await flush();
    expect(client.operations).toHaveLength(0);
    expect(screen.getByText("不能把文件夹复制或移动到它自己的子目录里。")).toBeDefined();
  });

  it("位移未过阈值是普通点击：不进拖拽态、不产生操作、无拖影", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    const startRow = row("a.txt");
    fireEvent.pointerDown(startRow, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 13, clientY: 10, pointerId: 1 });
    expect(document.querySelector('[data-pane-drag-ghost="true"]')).toBeNull();
    fireEvent.pointerUp(document, { clientX: 13, clientY: 10, pointerId: 1 });
    await flush();
    expect(client.operations).toHaveLength(0);
  });

  it("Escape 取消拖拽：拖影消失，松手不产生操作", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    fireEvent.pointerDown(row("a.txt"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 30, clientY: 11, pointerId: 1 });
    expect(document.querySelector('[data-pane-drag-ghost="true"]')).not.toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[data-pane-drag-ghost="true"]')).toBeNull();

    fireEvent.pointerUp(document, { clientX: 30, clientY: 11, pointerId: 1 });
    await flush();
    expect(client.operations).toHaveLength(0);
  });

  it("网格视图指针拖拽跨栏与列表同口径（票 #203）", async () => {
    const client = await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    // 切到网格视图（会话内两态开关，票 128）。
    fireEvent.click(screen.getByRole("button", { name: "切换列表 / 网格视图" }));
    await screen.findByText("a.txt");

    dragRowToPane({ name: "a.txt", toPane: 1 });
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    expect(client.operations[0]?.kind).toBe("move");
    expect(client.operations[0]?.destination).toEqual({
      rootId: "drive-c",
      segments: ["Users", "docs"],
    });
  });

  it("「+」按钮追加一栏：N 栏按序排列，仍全程可用", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    fireEvent.click(screen.getByRole("button", { name: "在末尾添加一栏（F5/F6 作用于下一栏）" }));

    await waitPanesLoaded(3);
    expect(panes()).toHaveLength(3);
    expect(closeButtons()).toHaveLength(3);
    // 第 3 栏成为活动栏且渲染同一份列表。
    expect(screen.getByText(/第 3 栏 · 活动栏/)).toBeDefined();
  });

  it("分屏态 Ctrl+T 新建标签落最右栏并激活，标签条仍然隐藏", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    // 新标签追加为最右一栏：原有两栏不被替换，三栏都在。
    await waitPanesLoaded(3);
    expect(panes()).toHaveLength(3);
    expect(closeButtons()).toHaveLength(3);
    expect(screen.getByText(/第 3 栏 · 活动栏/)).toBeDefined();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
  });
});

describe("N 栏平铺（票 #253）", () => {
  it("5 个标签 → 分屏 → 5 栏平铺：全部可见、每栏保底 320px、放不下横向滚动", async () => {
    await mount();

    for (let opened = 1; opened < 5; opened += 1) {
      fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    }
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(5));

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(5);
    expect(panes()).toHaveLength(5);
    expect(closeButtons()).toHaveLength(5);
    // 栏与标签一一对应：最后一栏就是最后打开的标签，没有留在标签条里的标签。
    expect(screen.getByText(/第 5 栏 · 活动栏/)).toBeDefined();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    const group = screen.getByRole("group", { name: "分屏栏" });
    expect(group.className).toContain("overflow-x-auto");
    expect(paneContainer(0).className).toContain("min-w-80");

    // 再点开关退出分屏：5 个标签按顺序回到标签条，活动标签不变。
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    const stacked = screen.getAllByRole("tab");
    expect(stacked).toHaveLength(5);
    expect(stacked[4]?.getAttribute("aria-selected")).toBe("true");
  });
});

describe("三栏稳定化（票 #61）", () => {
  /** Ctrl+Shift+\ 是加栏快捷键；物理键位固定为 Backslash，key 随布局可变。 */
  function addPaneKey() {
    fireEvent.keyDown(window, {
      key: "|",
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
    });
  }

  async function mountThreePanes() {
    const client = await mount();
    addPaneKey();
    await waitPanesLoaded(2);
    addPaneKey();
    await waitPanesLoaded(3);
    expect(panes()).toHaveLength(3);
    return client;
  }

  it("Ctrl+Shift+\\ 从单栏加到两栏、再加到三栏；Ctrl+\\ 仍只负责进入 / 退出分屏", async () => {
    await mount();

    addPaneKey();
    await waitPanesLoaded(2);
    expect(panes()).toHaveLength(2);

    addPaneKey();
    await waitPanesLoaded(3);
    expect(panes()).toHaveLength(3);
    expect(screen.getByText(/第 3 栏 · 活动栏/)).toBeDefined();

    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    expect(panes()).toHaveLength(1);
  });

  it("工具栏「添加分屏栏」按钮：Tab 到并按 Enter 追加第三栏", async () => {
    const user = userEvent.setup();
    await mount();

    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    await waitPanesLoaded(2);

    await tabUntil(
      user,
      () => document.activeElement?.getAttribute("aria-label") === "添加分屏栏（Ctrl+Shift+\\）",
    );
    await user.keyboard("{Enter}");

    await waitPanesLoaded(3);
    expect(panes()).toHaveLength(3);
  });

  it("第 3 栏栏头 ✕ 按 Enter 关闭标签：3 栏 → 2 栏 → 1 栏全程键盘", async () => {
    const user = userEvent.setup();
    await mountThreePanes();

    await tabUntil(user, () => document.activeElement === closeButtons()[2]);
    await user.keyboard("{Enter}");
    expect(panes()).toHaveLength(2);

    // 被关闭栏的按钮随组件卸载，焦点回到 body：重新 Tab 到剩下的活动栏。
    await tabUntil(user, () => document.activeElement === closeButtons()[1]);
    await user.keyboard("{Enter}");
    expect(panes()).toHaveLength(1);
    expect(closeButtons()).toHaveLength(0);
    // 只剩一个标签：自动退出分屏，标签条重新出现。
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("3 栏下 Tab 切换活动栏：第 3 栏拿到活动标记，地址栏随动", async () => {
    const user = userEvent.setup();
    await mountThreePanes();

    // 先把第 3 栏切到 docs，给地址栏随动一个可辨识目标。
    await tabToPaneList(user, 2);
    await user.keyboard("{ArrowDown}{Enter}");
    await screen.findByText("inside.txt");

    await tabToPaneList(user, 0);
    expect(screen.getByText(/第 1 栏 · 活动栏/)).toBeDefined();

    await tabToPaneList(user, 2);
    expect(screen.getByText(/第 3 栏 · 活动栏/)).toBeDefined();
    const crumbs = screen.getAllByText("docs");
    expect(crumbs.some((crumb) => crumb.getAttribute("aria-current") === "location")).toBe(true);
  });

  it("3 栏 F5/F6 按「下一栏」循环：第 3 栏的目标回到第 1 栏", async () => {
    const client = await mountThreePanes();

    // 第 2 栏 → docs；第 3 栏 → UNC 共享，三栏各一个不同目的地。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("inside.txt");

    fireEvent.mouseDown(panes()[2]);
    fireEvent.keyDown(window, { key: "l", ctrlKey: true });
    const input = await screen.findByRole("textbox", { name: "编辑地址（Ctrl+L）" });
    fireEvent.change(input, { target: { value: "\\\\nas\\share" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("archive");

    // 第 1 栏（Users）选中 a.txt → F5 复制到下一栏（第 2 栏 docs）。
    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F5" });
    await waitFor(() => expect(client.operations).toHaveLength(1));
    expect(client.operations[0]?.kind).toBe("copy");
    expect(client.operations[0]?.destination).toEqual(USERS_DOCS);

    // 第 2 栏（docs）→ F5 到下一栏（第 3 栏 UNC）。
    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F5" });
    await waitFor(() => expect(client.operations).toHaveLength(2));
    expect(client.operations[1]?.destination?.rootId).toBe("unc-fixture");

    // 第 3 栏（UNC）→ F5 循环回第 1 栏（Users）。
    fireEvent.mouseDown(panes()[2]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F5" });
    await waitFor(() => expect(client.operations).toHaveLength(3));
    expect(client.operations[2]?.destination).toEqual(USERS);

    // 同一栏按 F6 走同一条「下一栏」路径，语义换成移动。
    fireEvent.keyDown(window, { key: "F6" });
    await waitFor(() => expect(client.operations).toHaveLength(4));
    expect(client.operations[3]?.kind).toBe("move");
    expect(client.operations[3]?.destination).toEqual(USERS);
  });

  it("三栏选中集互不串扰，状态栏只显示活动栏的选中数", async () => {
    await mountThreePanes();

    // 第 1 栏选一行，第 2 栏全选，第 3 栏不选。
    fireEvent.mouseDown(panes()[0]);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    fireEvent.mouseDown(panes()[1]);
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(screen.getByText("已选中 3 项")).toBeDefined();

    fireEvent.mouseDown(panes()[2]);
    expect(screen.getByText("已选中 0 项")).toBeDefined();

    fireEvent.mouseDown(panes()[0]);
    expect(screen.getByText("已选中 1 项")).toBeDefined();
  });

  it("栏头路径尾段优先：窄栏祖先折叠为 …，当前目录仍可见（票 177）", async () => {
    // jsdom 无布局：注入宽度让 useCrumbPlan 结算出「祖先折叠」的计划。
    // offsetWidth / clientWidth 的 getter 定义在 HTMLElement.prototype。
    const offsetSpy = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        const widths: Record<string, number> = {
          "本地磁盘 (C:)": 200,
          Users: 120,
          "…": 100,
          "›": 20,
        };
        return widths[this.dataset.text ?? this.textContent ?? ""] ?? 100;
      });
    const clientSpy = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockImplementation(() => 300);
    try {
      await mount();

      fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
      await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));

      const trails = screen.getAllByTestId("pane-trail");
      expect(trails).toHaveLength(2);
      // 根折叠进 …，当前段 Users 保留；全路径 title 不丢（依赖 roots 异步解析，
      // 用 waitFor 收敛再断言）。
      expect(trails[0].textContent).toContain("…");
      expect(trails[0].textContent).toContain("Users");
      await waitFor(() => {
        expect(trails[0].getAttribute("title")).toBe("C:\\Users");
      });
    } finally {
      offsetSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });
});

describe("核心分页口径的图标开关", () => {
  it("启动脚本置位时不请求 Shell 图标，类型映射字形照常显示", async () => {
    window.__BUDDYX_NO_ENTRY_ICONS__ = true;
    expect(areEntryIconsEnabled()).toBe(false);

    const client = createBrowserStub();
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(1));
    expect(client.iconRequests).toEqual([]);
    expect(document.querySelector("[data-shell-icon]")).toBeNull();
  });

  it("缺省仍请求可见行的图标", async () => {
    expect(areEntryIconsEnabled()).toBe(true);

    const client = createBrowserStub();
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    await waitFor(() => expect(client.iconRequests.length).toBeGreaterThan(0));
  });
});

describe("单栏 / 分屏的面板关联（票 #254）", () => {
  it("单栏态只有一个面板，按活动 trigger 命名", async () => {
    await mount();

    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(1);
    expect(panels[0]?.getAttribute("aria-labelledby")).toBe(
      screen.getAllByRole("tab")[0]?.getAttribute("id"),
    );
  });

  it("分屏态每栏是独立 tabpanel：按栏头命名，不声称 tablist", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitPanesLoaded(2);

    // 分屏态没有标签条，也就没有 tablist 可声称。
    expect(screen.queryAllByRole("tablist")).toHaveLength(0);

    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(2);
    const labelledBy = panels.map((panel) => panel.getAttribute("aria-labelledby"));
    // 每栏指自己的栏头，不是同一个 id。
    expect(new Set(labelledBy).size).toBe(2);
    for (const id of labelledBy) {
      const header = document.getElementById(id ?? "");
      expect(header).not.toBeNull();
      expect(header?.textContent).toContain("栏");
    }
  });
});
