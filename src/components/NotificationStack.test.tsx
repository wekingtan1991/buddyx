// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import type { OperationView } from "../features/browser/useDirectoryBrowser";
import { NotificationStack } from "./NotificationStack";
import { OperationAutoDismiss } from "./OperationPanel";
import { Toast } from "./Toast";
import { AUTO_DISMISS_MS } from "./useAutoDismiss";

function operation(overrides: Partial<OperationView> = {}): OperationView {
  return {
    operationId: "op-1",
    kind: "copy",
    state: "completed",
    completed: 1,
    failed: 0,
    total: 1,
    currentName: "",
    canCancel: false,
    undoDegraded: false,
    failures: [],
    ...overrides,
  };
}

function renderTimers(operations: OperationView[], onDismiss: (id: string) => void) {
  return render(
    <NotificationStack>
      <OperationAutoDismiss key="timers" operations={operations} onDismiss={onDismiss} />
    </NotificationStack>,
  );
}

function stackOf(container: HTMLElement): HTMLElement {
  const stack = container.querySelector<HTMLElement>("[data-notification-stack]");
  if (!stack) {
    throw new Error("通知栈未渲染");
  }
  return stack;
}

/** 推进时间并让 React 消化计时器回调。 */
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  fireEvent(document, new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  setVisibility("visible");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("终态操作卡片的自动消失（票 #178）", () => {
  it("干净终态在 5s 后关闭", () => {
    const onDismiss = vi.fn();
    renderTimers([operation()], onDismiss);

    advance(AUTO_DISMISS_MS - 1);
    expect(onDismiss).not.toHaveBeenCalled();

    advance(1);
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith("op-1");
  });

  it("运行中常驻，绝不自动关闭", () => {
    const onDismiss = vi.fn();
    renderTimers([operation({ state: "running", canCancel: true })], onDismiss);

    advance(AUTO_DISMISS_MS * 4);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("有失败明细时常驻", () => {
    const onDismiss = vi.fn();
    renderTimers(
      [
        operation({
          state: "partiallyCompleted",
          failed: 1,
          failures: [
            { entryId: "e1", name: "a.txt", kind: "IO_ERROR", messageKey: "x", holder: null },
          ],
        }),
      ],
      onDismiss,
    );

    advance(AUTO_DISMISS_MS * 4);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("撤销降级时常驻", () => {
    const onDismiss = vi.fn();
    renderTimers([operation({ undoDegraded: true })], onDismiss);

    advance(AUTO_DISMISS_MS * 4);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("并发操作各自计时，互不重置", () => {
    const onDismiss = vi.fn();
    const { rerender } = renderTimers(
      [
        operation({ operationId: "op-1" }),
        operation({ operationId: "op-2", state: "running", canCancel: true }),
      ],
      onDismiss,
    );

    // 第二项晚 2s 进入终态；第一项的倒计时不因第二项变化而重置。
    advance(2000);
    rerender(
      <NotificationStack>
        <OperationAutoDismiss
          key="timers"
          operations={[operation({ operationId: "op-1" }), operation({ operationId: "op-2" })]}
          onDismiss={onDismiss}
        />
      </NotificationStack>,
    );

    advance(AUTO_DISMISS_MS - 2000);
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith("op-1");

    advance(2000);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(onDismiss).toHaveBeenLastCalledWith("op-2");
  });
});

describe("倒计时暂停与恢复（票 #178）", () => {
  it("悬停暂停，移开后重新计时", () => {
    const onDismiss = vi.fn();
    const { container } = renderTimers([operation()], onDismiss);
    const stack = stackOf(container);

    fireEvent.pointerEnter(stack);
    advance(AUTO_DISMISS_MS * 3);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.pointerLeave(stack);
    advance(AUTO_DISMISS_MS - 1);
    expect(onDismiss).not.toHaveBeenCalled();
    advance(1);
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("焦点在栈内时暂停，移出后重新计时", () => {
    const onDismiss = vi.fn();
    const { container } = render(
      <NotificationStack>
        <button type="button">关闭</button>
        <OperationAutoDismiss key="timers" operations={[operation()]} onDismiss={onDismiss} />
      </NotificationStack>,
    );
    const stack = stackOf(container);
    const button = stack.querySelector("button");
    if (!button) {
      throw new Error("栈内按钮未渲染");
    }

    fireEvent.focus(button);
    advance(AUTO_DISMISS_MS * 3);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.blur(button, { relatedTarget: document.body });
    advance(AUTO_DISMISS_MS);
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("窗口不可见时暂停，恢复可见后重新计时", () => {
    const onDismiss = vi.fn();
    renderTimers([operation()], onDismiss);

    setVisibility("hidden");
    advance(AUTO_DISMISS_MS * 3);
    expect(onDismiss).not.toHaveBeenCalled();

    setVisibility("visible");
    advance(AUTO_DISMISS_MS - 1);
    expect(onDismiss).not.toHaveBeenCalled();
    advance(1);
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe("Toast 的自动消失（票 #178）", () => {
  function renderToast(tone: "status" | "success" | "warning" | "danger") {
    const onDismiss = vi.fn();
    const { container } = render(
      <NotificationStack>
        <Toast key="toast" tone={tone} title="提示" dismissLabel="知道了" onDismiss={onDismiss} />
      </NotificationStack>,
    );
    return { onDismiss, container };
  }

  it("status 与 success 在 5s 后自动关闭", () => {
    for (const tone of ["status", "success"] as const) {
      const { onDismiss } = renderToast(tone);
      advance(AUTO_DISMISS_MS - 1);
      expect(onDismiss).not.toHaveBeenCalled();
      advance(1);
      expect(onDismiss).toHaveBeenCalledOnce();
      cleanup();
    }
  });

  it("warning 与 danger 常驻", () => {
    for (const tone of ["warning", "danger"] as const) {
      const { onDismiss } = renderToast(tone);
      advance(AUTO_DISMISS_MS * 4);
      expect(onDismiss).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("悬停时暂停计时", () => {
    const { onDismiss, container } = renderToast("status");
    fireEvent.pointerEnter(stackOf(container));
    advance(AUTO_DISMISS_MS * 2);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("新提示重置计时", () => {
    const onDismiss = vi.fn();
    const view = (key: string) => (
      <NotificationStack>
        <Toast key={key} tone="status" title="提示" dismissLabel="知道了" onDismiss={onDismiss} />
      </NotificationStack>
    );
    const { rerender } = render(view("notice-1"));

    advance(AUTO_DISMISS_MS - 1);
    rerender(view("notice-2"));
    advance(AUTO_DISMISS_MS - 1);
    expect(onDismiss).not.toHaveBeenCalled();

    advance(1);
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe("通知栈的层级与点击穿透（票 #178）", () => {
  it("容器不拦截点击，层级低于菜单与对话框", () => {
    const { container } = render(
      <NotificationStack>
        <Toast
          key="toast"
          tone="status"
          title="提示"
          dismissLabel="知道了"
          onDismiss={() => undefined}
        />
      </NotificationStack>,
    );
    const stack = stackOf(container);

    expect(stack.className).toContain("pointer-events-none");
    expect(stack.className).toContain("z-30");
    expect(stack.className).toContain("fixed");

    const card = stack.querySelector<HTMLElement>("[data-tone]");
    expect(card?.className).toContain("pointer-events-auto");
  });
});

describe("prefers-reduced-motion（票 #178）", () => {
  function stubMotionPreference(reduce: boolean) {
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches: query.includes("reduced-motion") ? reduce : false,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList,
    );
  }

  function renderToastCard(): HTMLElement | null {
    const { container } = render(
      <NotificationStack>
        <Toast
          key="toast"
          tone="status"
          title="提示"
          dismissLabel="知道了"
          onDismiss={() => undefined}
        />
      </NotificationStack>,
    );
    return container.querySelector<HTMLElement>("[data-tone]");
  }

  it("默认带入场起始态", () => {
    stubMotionPreference(false);
    expect(renderToastCard()?.style.opacity).toBe("0");
  });

  it("系统要求减少动效时不写入任何入场动效", () => {
    stubMotionPreference(true);
    const card = renderToastCard();

    expect(card?.style.opacity).toBe("");
    expect(card?.style.transform).toBe("");
  });
});
