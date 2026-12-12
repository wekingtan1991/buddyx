// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EntrySummary } from "../../ipc/contract";
import i18n, { DEFAULT_LANGUAGE } from "../../i18n";
import { EntryNameCell } from "./EntryNameCell";

const entry: EntrySummary = {
  id: "entry-1",
  name: "报告.txt",
  label: null,
  kind: "file",
  sizeBytes: 12,
  modifiedAtMs: 1_700_000_000_000,
  isPlaceholder: false,
  isSymlink: false,
};

function renderRenaming(handlers?: {
  onCommit?: (name: string) => Promise<void>;
  onCancel?: () => void;
}) {
  return render(
    <EntryNameCell
      entry={entry}
      iconUrl={undefined}
      editing={true}
      onRenameCommit={handlers?.onCommit ?? vi.fn<() => Promise<void>>()}
      onRenameCancel={handlers?.onCancel ?? vi.fn()}
    />,
  );
}

/** createEvent + fireEvent：拿到真实事件对象才能断言 defaultPrevented（票 #144）。 */
function keyDown(target: Element, init: { key: string; ctrlKey?: boolean; altKey?: boolean }) {
  const event = createEvent.keyDown(target, init);
  fireEvent(target, event);
  return event;
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("重命名输入的 WebView2 保留键拦截（票 #144）", () => {
  it("框内按 F5 / Ctrl+R / Alt+→ 只拦默认行为，输入内容保留", () => {
    renderRenaming();
    const input = screen.getByRole("textbox", { name: "重命名" });

    expect(keyDown(input, { key: "F5" }).defaultPrevented).toBe(true);
    expect(keyDown(input, { key: "r", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(keyDown(input, { key: "ArrowRight", altKey: true }).defaultPrevented).toBe(true);

    // 渲染器没被重载的间接证据：输入还在、内容还在。
    fireEvent.change(input, { target: { value: "报告 v2.txt" } });
    expect((input as HTMLInputElement).value).toBe("报告 v2.txt");
  });

  it("Enter 提交、Esc 取消的既有行为不变", () => {
    const onCommit = vi.fn<(name: string) => Promise<void>>();
    const onCancel = vi.fn();
    renderRenaming({ onCommit, onCancel });
    const input = screen.getByRole("textbox", { name: "重命名" });

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith("报告.txt");

    // `settled` 防重复：提交过一次后 Esc 不再触发取消。
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("未提交时 Esc 取消；打字键不拦", () => {
    const onCancel = vi.fn();
    renderRenaming({ onCancel });
    const input = screen.getByRole("textbox", { name: "重命名" });

    expect(keyDown(input, { key: "a" }).defaultPrevented).toBe(false);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
