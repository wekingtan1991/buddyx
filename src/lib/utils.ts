import { createCn } from "cn/config";

/**
 * 类名合并。
 *
 * 项目字号走 `--text-meta` / `--text-body` 自定义令牌，类名形如 `text-meta`；
 * 默认冲突表会把未知的 `text-*` 当颜色，导致 `text-meta` 与 `text-danger`
 * 互斥、字号被吃掉。这里把两个字号令牌注册进 font-size 组，保持
 * 「字号 + 颜色」可以同时存在。
 */
export const cn = createCn({
  extend: {
    classGroups: {
      "font-size": [{ text: ["body", "meta"] }],
    },
  },
});
