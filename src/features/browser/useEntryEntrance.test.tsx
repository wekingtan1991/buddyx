// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { useEntryEntrance } from "./useEntryEntrance";

/**
 * 票 #243：滚动复用行不重播进场动画的核心机制。
 *
 * 真机滚动只能靠 `tools/ui-e2e` 的 CDP 探针（`row-enter-no-replay`）验，jsdom 里
 * 用「同一 id 卸载后重新挂载」模拟虚拟列表的回收复用——行会重建，id 不变，
 * 这就是滚动复用在组件层的样子。
 */
function Probe({ id, seen }: { id: string; seen: Set<string> }) {
  const entering = useEntryEntrance(id, seen);
  return <span data-entering={entering ? "1" : "0"} />;
}

function enteringOf(container: HTMLElement): string | undefined {
  return container.querySelector("span")?.dataset.entering;
}

afterEach(cleanup);

describe("条目进场只播一次（票 #243）", () => {
  it("首次挂载播动画，卸载后同一 id 重新挂载不重播；新 id 照播", () => {
    const seen = new Set<string>();

    const first = render(<Probe id="a" seen={seen} />);
    expect(enteringOf(first.container)).toBe("1");
    first.unmount();

    // 滚出视口再滚回来：同一 id 重新挂载。
    const second = render(<Probe id="a" seen={seen} />);
    expect(enteringOf(second.container)).toBe("0");
    second.unmount();

    // 新建 / 粘贴出来的条目：id 没见过，进场动画照播。
    const added = render(<Probe id="b" seen={seen} />);
    expect(enteringOf(added.container)).toBe("1");
  });

  it("StrictMode 的双渲染不会吃掉首次动画", () => {
    const seen = new Set<string>();
    // 惰性初值只读不写，effect 才登记：两次渲染都读不到 id，都判 true。
    const first = render(<Probe id="strict" seen={seen} />, { reactStrictMode: true });
    expect(enteringOf(first.container)).toBe("1");
  });
});
