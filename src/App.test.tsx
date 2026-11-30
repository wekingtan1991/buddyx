// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("脚手架空应用", () => {
  it("默认用简体中文渲染界面文案", async () => {
    render(<App />);

    expect(
      await screen.findByText("为十万级目录打造的 Windows 文件管理器"),
    ).toBeDefined();
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("可切换到英文，并同步 html lang", async () => {
    render(<App />);

    await userEvent.selectOptions(screen.getByRole("combobox"), "en-US");

    expect(
      await screen.findByText(/A Windows file manager built/),
    ).toBeDefined();
    expect(document.documentElement.lang).toBe("en-US");
  });
});
