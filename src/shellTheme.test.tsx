// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import "./i18n";
import { TabStrip } from "./components/TabStrip";
import { Badge } from "./components/ui/Badge";
import { Button, IconButton } from "./components/ui/Button";
import { Dialog } from "./components/ui/Dialog";
import { Input } from "./components/ui/Input";
import { Kbd } from "./components/ui/Kbd";
import { Progress } from "./components/ui/Progress";
import { Toolbar, ToolbarSeparator } from "./components/ui/Toolbar";
import { TAB_PANEL_ID, tabTriggerId } from "./features/browser/tabA11y";

afterEach(cleanup);

/**
 * 外壳交互基元的行为级回归（票 #242）。
 *
 * 旧 shellTheme.test.ts 用 `?raw` 读基元源码、断言类名片段，迁移到 Radix 后
 * 那些断言只能测实现细节。这里改成真实交互：语义角色、键盘路径、焦点归属。
 */

describe("按钮与图标按钮", () => {
  it("保留可访问名称、禁用与开关语义", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <>
        <Button variant="primary" onClick={onClick}>
          确认
        </Button>
        <Button variant="secondary" disabled>
          取消
        </Button>
        <IconButton label="分屏开关" pressed onClick={onClick}>
          <ArrowLeft size={14} aria-hidden="true" />
        </IconButton>
      </>,
    );

    await user.click(screen.getByRole("button", { name: "确认" }));
    expect(onClick).toHaveBeenCalledTimes(1);

    const disabled = screen.getByRole("button", { name: "取消" });
    expect((disabled as HTMLButtonElement).disabled).toBe(true);
    await user.click(disabled);
    expect(onClick).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("button", { name: "分屏开关" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("图标按钮的可访问名称在按钮上，SVG 自身不进可访问树", () => {
    render(
      <IconButton label="后退">
        <ArrowLeft size={14} aria-hidden="true" data-testid="icon" />
      </IconButton>,
    );

    const button = screen.getByRole("button", { name: "后退" });
    expect(button.textContent).toBe("");
    const icon = button.querySelector("svg");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("输入框、徽标、键位与进度条", () => {
  it("只暴露语义，不泄漏实现细节", () => {
    render(
      <>
        <Input aria-label="过滤" placeholder="输入文件名" />
        <Badge tone="accent">占位文件</Badge>
        <Kbd>Ctrl+C</Kbd>
        <Progress value={64} label="复制进度" />
      </>,
    );

    expect(screen.getByRole("textbox", { name: "过滤" })).toBeDefined();
    expect(screen.getByText("占位文件").getAttribute("data-tone")).toBe("accent");
    expect(screen.getByText("Ctrl+C").tagName).toBe("KBD");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("64");
  });

  it("进度值越界时夹到 0–100", () => {
    render(
      <>
        <Progress value={-20} label="过小" />
        <Progress value={180} label="过大" />
      </>,
    );
    expect(screen.getByRole("progressbar", { name: "过小" }).getAttribute("aria-valuenow")).toBe(
      "0",
    );
    expect(screen.getByRole("progressbar", { name: "过大" }).getAttribute("aria-valuenow")).toBe(
      "100",
    );
  });
});

describe("工具栏", () => {
  it("工具栏是 role=toolbar，分隔条不进可访问树", () => {
    render(
      <Toolbar aria-label="导航">
        <Button>后退</Button>
        <ToolbarSeparator />
      </Toolbar>,
    );

    const toolbar = screen.getByRole("toolbar", { name: "导航" });
    expect(within(toolbar).queryAllByRole("separator")).toHaveLength(0);
    expect(within(toolbar).getByRole("button", { name: "后退" })).toBeDefined();
  });
});

describe("对话框（Radix Dialog）", () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          打开
        </button>
        <Dialog
          open={open}
          onClose={() => setOpen(false)}
          title="确认删除"
          description="此操作不可撤销"
          footer={<Button>确认</Button>}
        >
          <Input aria-label="文件名" />
        </Dialog>
      </>
    );
  }

  it("打开聚焦首个控件、Tab 在面板内循环、Esc 关闭、焦点还给触发元素", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const trigger = screen.getByRole("button", { name: "打开" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "确认删除" });
    const input = within(dialog).getByRole("textbox", { name: "文件名" });
    expect(document.activeElement).toBe(input);

    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "确认" }));
    await user.tab();
    expect(document.activeElement).toBe(input);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("关掉后重开仍走同一个键盘路径（FocusScope 不残留）", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "打开" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "打开" }));
    const dialog = await screen.findByRole("dialog", { name: "确认删除" });
    expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "文件名" }));
  });
});

describe("标签条（自绘 roving tablist）", () => {
  function Harness() {
    const [active, setActive] = useState("one");
    const tabs = [
      { id: "one", label: "一" },
      { id: "two", label: "二" },
    ].map((tab) => ({ ...tab, active: tab.id === active }));
    return (
      <>
        <TabStrip
          tabs={tabs}
          onActivate={setActive}
          onClose={() => undefined}
          onNew={() => undefined}
        />
        {/* 面板由 App 摆位，这里按同一 id 约定复刻一个，验证 trigger ↔ 面板关联。 */}
        <div role="tabpanel" id={TAB_PANEL_ID} aria-labelledby={tabTriggerId(active)} />
      </>
    );
  }

  function ClosableHarness() {
    const [tabs, setTabs] = useState([
      { id: "one", label: "一" },
      { id: "two", label: "二" },
      { id: "three", label: "三" },
    ]);
    return (
      <TabStrip
        tabs={tabs.map((tab, index) => ({ ...tab, active: index === 0 }))}
        onActivate={() => undefined}
        onClose={(id) => setTabs((current) => current.filter((tab) => tab.id !== id))}
        onNew={() => undefined}
      />
    );
  }

  it("方向键在标签间移动并同步 aria-selected / data-state / roving tabindex", async () => {
    render(<Harness />);

    const [first, second] = screen.getAllByRole("tab");
    first.focus();
    expect(first.getAttribute("aria-selected")).toBe("true");
    // 样式语汇走 data-state（票 #254 对齐 shadcn Tabs），语义仍留 aria-selected。
    expect(first.getAttribute("data-state")).toBe("active");
    expect(second.getAttribute("data-state")).toBe("inactive");
    expect(first.getAttribute("tabindex")).toBe("0");
    expect(second.getAttribute("tabindex")).toBe("-1");

    fireEvent.keyDown(first, { key: "ArrowRight" });
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    expect(second.getAttribute("data-state")).toBe("active");
    expect(document.activeElement).toBe(second);
    expect(second.getAttribute("tabindex")).toBe("0");

    fireEvent.keyDown(second, { key: "Home" });
    await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "End" });
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(second);
  });

  it("trigger 的 aria-controls 指向面板，面板按活动 trigger 命名", async () => {
    render(<Harness />);

    const [first, second] = screen.getAllByRole("tab");
    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("id")).toBe(TAB_PANEL_ID);
    expect(first.getAttribute("aria-controls")).toBe(TAB_PANEL_ID);
    // 非活动标签不声称控制一个不存在的面板（单栏态只有一个面板）。
    expect(second.getAttribute("aria-controls")).toBeNull();
    expect(panel.getAttribute("aria-labelledby")).toBe(first.getAttribute("id"));

    fireEvent.keyDown(first, { key: "ArrowRight" });
    await waitFor(() =>
      expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
        second.getAttribute("id"),
      ),
    );
  });

  it("关闭后焦点落点：右邻 → 左邻 → 「新建标签」按钮", async () => {
    const user = userEvent.setup();
    render(<ClosableHarness />);

    // 关中间那个 → 右邻（三）。
    await user.click(screen.getByRole("button", { name: /关闭 二/ }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("tab", { name: "三" })),
    );

    // 只剩一、三：关尾部的三 → 左邻（一）。
    await user.click(screen.getByRole("button", { name: /关闭 三/ }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("tab", { name: "一" })),
    );

    // 关掉最后一个 → 「新建标签」按钮，标签条不空悬无落点。
    await user.click(screen.getByRole("button", { name: /关闭 一/ }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /新建标签/ })),
    );
  });
});
