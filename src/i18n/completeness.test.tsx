// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import App from "../App";
import { createBrowserStub } from "../test/browserStub";
import i18n from "./index";
import enUS from "./locales/en-US.json";
import zhCN from "./locales/zh-CN.json";

/** 中日韩统一表意文字（含扩展 A）；英文界面里不该出现。 */
const CJK = /[\u3400-\u9fff]/;

/**
 * 允许在英文界面里出现中文的键：语言名按惯例写成它自己的语言。
 * 新增例外必须同时在这里和验收说明里写清楚理由。
 */
const NATIVE_LANGUAGE_KEYS = new Set(["language.zhCN"]);

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("zh-CN");
});

/** 把嵌套的翻译表拍平成 `a.b.c` → 字符串。 */
function flatten(value: unknown, prefix = ""): Map<string, string> {
  const entries = new Map<string, string>();
  if (typeof value !== "object" || value === null) {
    return entries;
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof child === "string") {
      entries.set(path, child);
    } else {
      for (const [nestedKey, nestedValue] of flatten(child, path)) {
        entries.set(nestedKey, nestedValue);
      }
    }
  }
  return entries;
}

describe("en-US 文案完整度（票 #14 验收）", () => {
  it("两份语言的键完全对齐，且没有空文案", () => {
    const zh = flatten(zhCN);
    const en = flatten(enUS);

    expect([...en.keys()].sort()).toEqual([...zh.keys()].sort());
    for (const [key, text] of [...zh, ...en]) {
      expect(text.trim(), `${key} 不能是空文案`).not.toBe("");
    }
  });

  it("en-US 里没有中文残留（语言名例外）", () => {
    const offenders = [...flatten(enUS)]
      .filter(([key, text]) => CJK.test(text) && !NATIVE_LANGUAGE_KEYS.has(key))
      .map(([key]) => key);

    expect(offenders).toEqual([]);
  });

  it("英文界面渲染后，除语言下拉外没有中文", async () => {
    await i18n.changeLanguage("en-US");
    render(<App client={createBrowserStub()} />);
    await screen.findByText("3 items");

    // 语言下拉按惯例列出各语言自己的写法，检查时剔除。
    const visible = document.body.cloneNode(true) as HTMLElement;
    for (const select of visible.querySelectorAll("select")) {
      select.remove();
    }

    const text = visible.textContent ?? "";
    const cjkFragments = text.match(/[\u3400-\u9fff]/g) ?? [];
    expect(cjkFragments).toEqual([]);
  });
});
