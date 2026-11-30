import process from "node:process";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],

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
}));
