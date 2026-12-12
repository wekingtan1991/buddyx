// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { UndoOutcome } from "./ipc/contract";
import { createBrowserStub } from "./test/browserStub";

vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => {
      const visible = Math.min(count, 20);
      return {
        getVirtualItems: () => Array.from({ length: visible }, (_, index) => virtualItem(index)),
        getTotalSize: () => virtualTotal(count),
        scrollToIndex: () => undefined,
        scrollToOffset: () => undefined,
      };
    },
  };
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

/** 选中一行、提交固定盘删除，再推一份指定状态的进度。 */
async function mountWithDelete(state: "running" | "completed") {
  const stub = createBrowserStub();
  render(<App client={stub} />);
  await screen.findByText("共 3 项");
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "Delete" });
  await waitFor(() => {
    expect(stub.deletions).toHaveLength(1);
  });
  stub.emitOperationProgress({
    operationId: stub.deletions[0]?.operationId ?? "",
    kind: "delete",
    state,
    completed: state === "completed" ? 1 : 0,
    failed: 0,
    total: 1,
    currentName: "",
    failures: [],
    undoDegraded: false,
  });
  return stub;
}

function notificationStack(): HTMLElement {
  const stack = document.querySelector<HTMLElement>("[data-notification-stack]");
  if (!stack) {
    throw new Error("通知栈未渲染");
  }
  return stack;
}

describe("右下角进度卡片（票 #178）", () => {
  it("卡片挂在固定定位的通知栈里，不占文档流", async () => {
    await mountWithDelete("running");
    // progressbar 在 queued 快照就已渲染，findByRole 会抢在 running 提交前命中；
    // 标题必须等 running 文案落地，否则硬读 textContent 会拿到「操作排队中」（#296）。
    // findByText 自身即断言：标题带操作类型，单操作也能看出「删除 · 正在处理」。
    await screen.findByText("删除 · 正在处理");

    const stack = notificationStack();
    expect(stack.className).toContain("fixed");
    expect(stack.className).toContain("pointer-events-none");
    expect(stack.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it("终态按 Esc 关闭卡片，焦点回到列表", async () => {
    await mountWithDelete("completed");
    const close = await screen.findByRole("button", { name: "关闭" });
    // 关闭按钮在 DOM commit 时即可见，但 window 的 keydown 监听是在 passive effect
    // 里重挂的：此刻监听器可能仍是「非终态」闭包，Esc 会走 cancel no-op 关不掉卡片。
    // 等终态标题落地 + 焦点稳定点，各过一次 act 边界让 effect flush（#296）。
    await screen.findByText("删除 · 已完成");
    close.focus();
    await waitFor(() => {
      expect(document.activeElement).toBe(close);
    });

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement?.getAttribute("role")).toBe("listbox");
    });
  });

  it("点 × 关闭卡片后焦点回到列表", async () => {
    await mountWithDelete("completed");
    fireEvent.click(await screen.findByRole("button", { name: "关闭" }));

    await waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement?.getAttribute("role")).toBe("listbox");
    });
  });

  it("运行中按 Esc 仍是取消，卡片不消失", async () => {
    const stub = await mountWithDelete("running");
    await screen.findByRole("progressbar");

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(stub.cancelledOperations).toHaveLength(1);
    });
    expect(screen.getByRole("progressbar")).toBeDefined();
  });
});

describe("通知条目全文提示（票 #235 第 5 条）", () => {
  it("改名恢复通知的截断条目带 title 显示完整条目名", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 1, capacity: 20 };
    const outcome: UndoOutcome = {
      kind: "delete",
      completed: 1,
      skipped: 0,
      failures: [],
      renames: [{ from: "docs", to: "docs (冲突恢复)" }],
      state: { canUndo: false, depth: 0, capacity: 20 },
    };
    stub.nextUndoOutcome = outcome;
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });

    const item = await screen.findByText("docs → docs (冲突恢复)");
    expect(item.getAttribute("title")).toBe("docs → docs (冲突恢复)");
  });
});
