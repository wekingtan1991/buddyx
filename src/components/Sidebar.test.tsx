// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { useDirectoryBrowser } from "../features/browser/useDirectoryBrowser";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import type { IpcClient } from "../ipc/client";
import { createBrowserStub } from "../test/browserStub";
import { Sidebar } from "./Sidebar";

function Harness({ client }: { client: IpcClient }) {
  const controller = useDirectoryBrowser(client);
  return <Sidebar controller={controller} />;
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("侧栏导航", () => {
  it("显示快速访问与驱动器树，并高亮当前位置", async () => {
    render(<Harness client={createBrowserStub()} />);

    expect(screen.getByText("快速访问")).toBeDefined();
    expect(screen.getByText("此电脑")).toBeDefined();
    const home = await screen.findByRole("button", { name: "主目录" });
    expect(home.getAttribute("aria-current")).toBe("location");
    expect(screen.getByRole("button", { name: "本地磁盘 (C:)" }).getAttribute("aria-current")).toBe(
      "location",
    );
  });

  it("截断的导航项带 title 显示全名（票 #235 第 4 条）", async () => {
    render(<Harness client={createBrowserStub()} />);

    const home = await screen.findByRole("button", { name: "主目录" });
    expect(home.getAttribute("title")).toBe("主目录");
    expect(screen.getByRole("button", { name: "本地磁盘 (C:)" }).getAttribute("title")).toBe(
      "本地磁盘 (C:)",
    );
  });

  it("点击快速访问项跳转到对应目录", async () => {
    const client = createBrowserStub();
    render(<Harness client={client} />);

    await userEvent.click(await screen.findByRole("button", { name: "下载" }));

    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: ["Users", "docs"],
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "下载" }).getAttribute("aria-current")).toBe(
        "location",
      );
    });
  });

  it("键盘 Tab 到驱动器按钮后 Enter 可跳转", async () => {
    const client = createBrowserStub();
    render(<Harness client={client} />);

    await screen.findByRole("button", { name: "主目录" });
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toBe(
      "刷新驱动器列表",
    );
    await userEvent.tab();
    expect((document.activeElement as HTMLElement).textContent).toBe("本地磁盘 (C:)");
    await userEvent.keyboard("{enter}");

    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: [],
    });
  });

  it("手动刷新后新插入的盘符出现在侧栏，当前目录不动", async () => {
    const client = createBrowserStub();
    render(<Harness client={client} />);
    await screen.findByRole("button", { name: "本地磁盘 (C:)" });
    client.home = {
      ...client.home,
      roots: [
        { id: "drive-c", label: "C:", kind: "drive" },
        { id: "drive-d", label: "D:", kind: "drive" },
      ],
    };

    await userEvent.click(screen.getByRole("button", { name: "刷新驱动器列表" }));

    expect(await screen.findByRole("button", { name: "本地磁盘 (D:)" })).toBeDefined();
    // 刷新根不是导航：当前目录的高亮不该被动过。
    expect(screen.getByRole("button", { name: "主目录" }).getAttribute("aria-current")).toBe(
      "location",
    );
    expect(screen.getByRole("button", { name: "本地磁盘 (C:)" }).getAttribute("aria-current")).toBe(
      "location",
    );
  });

  it("手动刷新后拔掉的盘符从侧栏消失", async () => {
    const client = createBrowserStub();
    client.home = {
      ...client.home,
      roots: [
        { id: "drive-c", label: "C:", kind: "drive" },
        { id: "drive-d", label: "D:", kind: "drive" },
      ],
    };
    render(<Harness client={client} />);
    await screen.findByRole("button", { name: "本地磁盘 (D:)" });
    client.home = { ...client.home, roots: [{ id: "drive-c", label: "C:", kind: "drive" }] };

    await userEvent.click(screen.getByRole("button", { name: "刷新驱动器列表" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "本地磁盘 (D:)" })).toBeNull();
    });
    expect(screen.getByRole("button", { name: "本地磁盘 (C:)" })).toBeDefined();
  });
});
