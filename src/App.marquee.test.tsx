// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

/**
 * jsdom 没有布局：真实的虚拟列表量不到视口高度就不会渲染任何行，
 * 框选的矩形命中也无从谈起。这里把虚拟器换成「全部渲染」的替身，
 * 只绕过测量，不改被测行为（起手判定、命中写入、Esc 取消仍走真实
 * 手势装配与控制器）。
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
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

/** 给所有行 stub 视口矩形：行高 24、竖排；框选命中计算读这份几何。 */
function stubRowRects(rows: readonly HTMLElement[]): void {
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () =>
      ({ left: 0, top: index * 24, right: 200, bottom: index * 24 + 24 }) as DOMRect;
  });
}

function rows(): HTMLElement[] {
  // 侧栏（根 / 快速访问）也有 role=option；框选断言只关心文件行。
  return screen.getAllByRole("option").filter((row) => row.dataset.entryIndex !== undefined);
}

async function mount() {
  const stub = createBrowserStub();
  render(<App client={stub} />);
  await screen.findByText("共 3 项");
  const listbox = screen.getByRole("listbox");
  stubRowRects(rows());
  return { stub, listbox };
}

describe("空白框选（票 #237）", () => {
  it("空白拖框盖住两行，松手选中它们且不碰框外行", async () => {
    const { listbox } = await mount();
    // 框 (30,30)→(150,70)：盖住行 1（24–48）与行 2（48–72），行 0（0–24）不相交。
    fireEvent.pointerDown(listbox, { button: 0, pointerId: 1, clientX: 30, clientY: 30 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 150, clientY: 70 });

    const overlay = document.querySelector<HTMLElement>("[data-marquee]")!;
    expect(overlay.style.display).toBe("block");
    const all = rows();
    expect(all[1]?.dataset.marqueeHit).toBe("true");
    expect(all[2]?.dataset.marqueeHit).toBe("true");
    expect(all[0]?.dataset.marqueeHit).toBeUndefined();

    fireEvent.pointerUp(document, { pointerId: 1, clientX: 150, clientY: 70, ctrlKey: false });

    expect(all[1]?.getAttribute("aria-selected")).toBe("true");
    expect(all[2]?.getAttribute("aria-selected")).toBe("true");
    expect(all[0]?.getAttribute("aria-selected")).toBe("false");
    // 结算后的重渲染清掉预览属性，行上不留 data-marquee-hit。
    expect(all[1]?.dataset.marqueeHit).toBeUndefined();
  });

  it("普通框选落成空白小框 = 清空既有选区", async () => {
    const { listbox } = await mount();
    fireEvent.click(rows()[0], { ctrlKey: true });
    expect(rows()[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.pointerDown(listbox, { button: 0, pointerId: 1, clientX: 30, clientY: 5 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 34, clientY: 8, ctrlKey: false });

    expect(rows()[0]?.getAttribute("aria-selected")).toBe("false");
  });

  it("Ctrl+框选 = 纯并集追加，不丢已有选区", async () => {
    const { listbox } = await mount();
    fireEvent.click(rows()[0], { ctrlKey: true });

    // Ctrl 按住拖框只盖行 1（框 30→44 在行 1 的 24–48 之内）：行 0 的既有
    // 离散选区保留，行 2 不被圈入。
    fireEvent.pointerDown(listbox, { button: 0, pointerId: 1, clientX: 30, clientY: 30 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 150, clientY: 44 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 150, clientY: 44, ctrlKey: true });

    expect(rows()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(rows()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(rows()[2]?.getAttribute("aria-selected")).toBe("false");
  });

  it("Esc 取消当前框选，不写选区", async () => {
    const { listbox } = await mount();
    fireEvent.pointerDown(listbox, { button: 0, pointerId: 1, clientX: 30, clientY: 5 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 150, clientY: 70 });
    fireEvent.keyDown(window, { key: "Escape" });

    const overlay = document.querySelector<HTMLElement>("[data-marquee]")!;
    expect(overlay.style.display).toBe("none");
    expect(rows().every((row) => row.dataset.marqueeHit === undefined)).toBe(true);

    // 取消后的 pointerup 不再结算（会话已被 Esc 清掉）。
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 150, clientY: 70, ctrlKey: false });
    expect(rows().every((row) => row.getAttribute("aria-selected") === "false")).toBe(true);
  });

  it("条目上按下不框选（与内部拖拽互斥），空白原地点击不动选区", async () => {
    const { listbox } = await mount();
    const all = rows();
    // 条目行上按下拖动：走拖拽起手（paneInteractions），不出框选矩形。
    fireEvent.pointerDown(all[0], {
      button: 0,
      pointerId: 1,
      clientX: 5,
      clientY: 10,
    });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 150, clientY: 80 });
    const overlay = document.querySelector<HTMLElement>("[data-marquee]")!;
    expect(overlay.style.display).not.toBe("block");
    expect(all.every((row) => row.dataset.marqueeHit === undefined)).toBe(true);
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 150, clientY: 80, ctrlKey: false });

    // 空白原地点击（未过阈值）：不动选区，也不出框。
    fireEvent.pointerDown(listbox, { button: 0, pointerId: 1, clientX: 30, clientY: 5 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 34, clientY: 8, ctrlKey: false });
    expect(overlay.style.display).not.toBe("block");
    expect(all.every((row) => row.getAttribute("aria-selected") === "false")).toBe(true);
  });
});
