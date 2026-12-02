import { describe, expect, it } from "vitest";

import enUS from "./locales/en-US.json";
import zhCN from "./locales/zh-CN.json";

/** 用 Vite 的 raw glob 读后端源码，测试文件不依赖 Node API。 */
const rustSources = import.meta.glob<string>("/src-tauri/src/**/*.rs", {
  eager: true,
  query: "?raw",
  import: "default",
});
const fixtures = import.meta.glob<Record<string, unknown>>("/src-tauri/tests/fixtures/*.json", {
  eager: true,
  import: "default",
});

/**
 * 把翻译表拍平成 key 集合。与 completeness.test.tsx 的拍平语义一致；
 * 本文件只关心 key，文案内容由那份测试负责。
 */
function flattenKeys(value: unknown, prefix = ""): Set<string> {
  const keys = new Set<string>();
  if (typeof value !== "object" || value === null) {
    return keys;
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof child === "string") {
      keys.add(path);
    } else {
      for (const nested of flattenKeys(child, path)) {
        keys.add(nested);
      }
    }
  }
  return keys;
}

/**
 * Rust 端能下发的 messageKey：源码里所有 `ipc.error.*` 字符串字面量。
 * 注释会被剥掉，文档里举例的 key 不算真实下发。
 */
function rustMessageKeys(): Set<string> {
  const keys = new Set<string>();
  for (const source of Object.values(rustSources)) {
    // `[^:]` 排除 `://`，否则会把 buddyx:// 这样的协议字符串误判成行注释。
    const code = source.replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const match of code.matchAll(/"(ipc\.error\.[A-Za-z0-9_.-]+)"/g)) {
      keys.add(match[1]);
    }
  }
  return keys;
}

/** 契约快照里出现的 messageKey，防止 fixture 写了没有文案的样例。 */
function fixtureMessageKeys(): Set<string> {
  const keys = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        collect(item);
      }
      return;
    }
    if (typeof value !== "object" || value === null) {
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "messageKey" && typeof child === "string") {
        keys.add(child);
      } else {
        collect(child);
      }
    }
  };
  for (const fixture of Object.values(fixtures)) {
    collect(fixture);
  }
  return keys;
}

/** 按语言分别报错，漏一边就能一眼看出是哪边。 */
function missingTranslations(keys: Set<string>): string[] {
  const zh = flattenKeys(zhCN);
  const en = flattenKeys(enUS);
  const missing: string[] = [];
  for (const key of [...keys].sort()) {
    if (!zh.has(key)) {
      missing.push(`zh-CN 缺少 ${key}`);
    }
    if (!en.has(key)) {
      missing.push(`en-US 缺少 ${key}`);
    }
  }
  return missing;
}

describe("messageKey → i18n 文案门禁（票 #37）", () => {
  it("Rust 源码下发的每个 messageKey 都有两种语言文案", () => {
    const keys = rustMessageKeys();
    // 扫描器失效时不能因为「一个都没找到」而假绿。
    expect(keys.size).toBeGreaterThanOrEqual(20);
    expect(missingTranslations(keys)).toEqual([]);
  });

  it("契约 fixture 里的每个 messageKey 都有两种语言文案", () => {
    expect(missingTranslations(fixtureMessageKeys())).toEqual([]);
  });
});
