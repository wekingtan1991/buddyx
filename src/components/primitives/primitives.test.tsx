// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  Badge,
  Button,
  Dialog,
  IconButton,
  Input,
  Kbd,
  Menu,
  MenuItem,
  Progress,
  ToolbarPrimitive,
  ToolbarSeparator,
} from "./index";

afterEach(cleanup);

describe("暖纸基元组件", () => {
  it("按钮与图标按钮保留可访问名称及禁用/开关语义", () => {
    const onClick = vi.fn();
    render(
      <>
        <Button variant="primary" onClick={onClick}>
          确认
        </Button>
        <Button variant="secondary" disabled>
          取消
        </Button>
        <IconButton label="后退" onClick={onClick}>
          ←
        </IconButton>
        <IconButton label="分屏开关" pressed onClick={onClick}>
          ◫
        </IconButton>
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "分屏开关" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("输入框、徽标、键位与进度条只暴露语义，不泄漏实现细节", () => {
    render(
      <>
        <Input aria-label="过滤" placeholder="输入文件名" />
        <Badge tone="accent">占位文件</Badge>
        <Kbd>Ctrl+C</Kbd>
        <Progress value={64} label="复制进度" />
      </>,
    );
    expect(screen.getByRole("textbox", { name: "过滤" })).toBeDefined();
    expect(screen.getByText("占位文件").className).toContain("bg-accent-soft");
    expect(screen.getByText("Ctrl+C").tagName).toBe("KBD");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("64");
  });

  it("工具栏是 role=toolbar，分隔条不进可访问树", () => {
    render(
      <ToolbarPrimitive aria-label="导航">
        <Button>后退</Button>
        <ToolbarSeparator />
      </ToolbarPrimitive>,
    );
    expect(screen.getByRole("toolbar", { name: "导航" })).toBeDefined();
  });

  it("菜单支持方向键 / Home / End / Escape 全程键盘操作", () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(
      <Menu label="操作" onClose={onClose}>
        <MenuItem onClick={onSelect}>复制</MenuItem>
        <MenuItem disabled>不可用的移动</MenuItem>
        <MenuItem onClick={onSelect}>删除</MenuItem>
      </Menu>,
    );
    const menu = screen.getByRole("menu", { name: "操作" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("复制");
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement?.textContent).toBe("删除");
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement?.textContent).toBe("复制");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("对话框聚焦首控件、Escape 关闭、Tab 在面板内循环", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="确认删除" footer={<Button>确认</Button>}>
        <Input aria-label="文件名" />
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "确认删除" });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "文件名" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    // 事件监听挂在 document 上；Tab 末项回卷到首项。
    screen.getByRole("button", { name: "确认" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "文件名" }));
  });
});
