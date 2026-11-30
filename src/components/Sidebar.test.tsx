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
    expect(screen.getByText("驱动器")).toBeDefined();
    const home = await screen.findByRole("button", { name: "主目录" });
    expect(home.getAttribute("aria-current")).toBe("location");
    expect(screen.getByRole("button", { name: "本地磁盘 (C:)" }).getAttribute("aria-current")).toBe(
      "location",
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
    expect((document.activeElement as HTMLElement).textContent).toBe("本地磁盘 (C:)");
    await userEvent.keyboard("{enter}");

    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: [],
    });
  });
});
