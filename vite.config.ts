import { fileURLToPath } from "node:url";
import process from "node:process";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],

  // 与 tsconfig.json 的 paths 对齐：源码只用 @/ 逻辑别名，不写相对穿层路径。
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },

  // Vite 选项只为 Tauri 开发/构建服务：
  // 1. 不清屏，避免 Rust 编译错误被覆盖
  clearScreen: false,
  // 2. Tauri 期望固定端口，端口被占时直接失败而不是悄悄换端口
  server: {
    port: 1420,
    strictPort: true,
    host: host ?? false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. 不让 Vite 监听 Rust 源码目录
      ignored: ["**/src-tauri/**"],
    },
  },

  /**
   * 票 #181：jsdom 里的真实键盘 / 焦点遍历用例，预算必须比库默认值宽。
   *
   * 默认 `testTimeout: 5000` 与 `asyncUtilTimeout: 1000` 是按空载机器定的；
   * 本机残留进程或 CI 共享 runner 一挤，`App.split.test.tsx` 的 `tabUntil`
   * （最多 60 次 `user.tab()`）就会精确撞在 5s 上被判红——那是预算不足，
   * 不是行为回归。这里**只放宽等待时间**，不动任何断言、不加重试。
   */
  test: {
    setupFiles: ["./src/test/setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 15_000,
  },
}));
