# UI 真机验证 harness（票 #171）

把 #93 / #103 时期 `.scratch/cdp.mjs`、`interact.mjs` 的一次性探针升格为常驻 harness：
用 Playwright 官方 `chromium.connectOverCDP` 连真 WebView2，验证真渲染、真滚动、
真键事件链路。测试 socket 服务不进产品二进制，产品代码零改动。

## 调试口怎么来的（方案 A，用户 2026-12-06 拍板）

票面 originally 设想用 env `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 激活调试口，但当前
Tauri 2.13 / wry 0.58 无条件用 COM 选项覆盖该 env，env 方案实证不成立。故改为构建期注入：

- `build-cdp-bin.mjs` 先挑一个空闲端口（**永久跳过 9222**，那是别的会话 headless Edge
  的调试口），把 `--remote-debugging-port=<port> --remote-allow-origins=*` 写进临时 config，
  用 `pnpm tauri build --no-bundle --ci --config <临时 config>` 构建**测试专用**二进制。
- `--config` 按 key 深合并进 `app.windows[0].additionalBrowserArgs`，调试口被烘焙进测试二进制；
  临时 config / 测试 exe / manifest 全落 `.scratch/ui-e2e/cdp-build/`（gitignore）。
- 构建前备份 `<CARGO_TARGET_DIR>/release/buddyx.exe`，构建后还原并校验 SHA256，
  **发布二进制零改动、默认仍不开调试口**；`src/`、`src-tauri/` 零改动。
- harness 运行时从 manifest 读烘焙端口，端口不在运行时改。端口被占会明确拒绝（exit 2），
  就绪后再校验监听进程带 `com.buddyx.app` 标识，**绝不盲连 buddy-edge-test 等他人实例**。

## 前置

- 解锁、窗口可见的前台会话（ADR-0006：锁屏下 WebView2 不加载页面，数字与截图无效）。
- 已 `pnpm install`；首次运行 harness 会自动构建测试二进制（约数分钟，含 tauri 编译）。
- WebView2 运行时；典型夹具缺省就地生成到 `%LOCALAPPDATA%\BuddyX\perf-fixtures\typical-1000`
  （与 perf-check 同一份，1000 项），也可用 `--fixture` 指定。
- Playwright 只用来连接 CDP，不需要 `playwright install` 下载浏览器。

## 运行

```bash
pnpm test:ui                       # 复用 manifest 的测试二进制；产物落 .scratch/ui-e2e/
pnpm test:ui:build                 # 只重建测试二进制（挑空闲端口、跳过 9222）
pnpm test:ui -- --build            # 强制重建后再跑
pnpm test:ui -- --build-port 9333  # 重建时偏好端口；被占则自动另挑
pnpm test:ui -- --fixture D:\fixtures\typical-1000
pnpm test:ui:verify                # 契约自检：不启应用，任意环境可跑
```

其他选项：`--artifacts <dir>`、`--result-json <path>`、`--help`。
端口由构建期烘焙，运行时不接受 `--port` 覆盖（避免连错实例）。

## 五条 smoke

1. `typical-1000-rows`：面包屑指向 `typical-1000`，虚拟列表渲染出 `[role="option"]`。
2. `wheel-scroll-viewport`：真实滚轮滚动后，视口首行的 `data-entry-index` 更新。
3. `cdp-key-navigation`：`Input.dispatchKeyEvent` 发真 ArrowDown，
   `[role="listbox"]` 的 `aria-activedescendant` 跟随变化。
4. `row-enter-no-replay`（票 #243）：首屏行带 `row-enter`（进场动画真的接线）→
   滚到 2000px 再滚回 → 同一 `data-entry-index` 的行**不带** `row-enter`
   （`useEntryEntrance` 的已见集合拦住了滚动复用行的重播）。jsdom 测不了真滚动，
   这条只能在真机验。
5. `pane-drag-move-cross-pane`（票 203）：Ctrl+\ 进分屏 → 第 2 栏经地址栏跳到夹具
   同卷的空目标目录（`perf-fixtures/ui-e2e-drag-target`，同 rootId 默认移动）→
   CDP 合成鼠标按下第 1 栏首行、分段移动过阈值（断言自绘拖影在场）→ 松手落第 2 栏，
   以文件系统为真相核对移动落盘 + 两栏 UI 反映。断言后自动把文件搬回夹具并删目标
   目录，可重复跑不留夹具漂移；恢复失败仅 WARN 不改判。

等待一律 `locator` / `expect.poll`，harness 内没有 sleep 式等待；session.ps1 中的
`Start-Sleep` 只出现在带上限注释的孤儿清理与 CDP 就绪轮询里（perf-check 同口径）。

## 退出码与产物

`0` 通过 / `1` smoke 红 / `2` 测量失败（锁屏、启动失败、CDP 不可用；session 的
夹具不可用 exit 3 也映射为 2）。json reporter 落 `result.json`，含每条 smoke 的
状态、耗时、错误信息与告警；失败同时留 `<case>.png` 截图和 `<case>-trace.zip`。
成功时留全量 `trace.zip`。`session.json` 记 exe / 夹具 / pid / 端口，便于复现。

## 实例独占（#163 协调）

每次启动前按 `buddyx.exe` 进程名与 `com.buddyx.app` user-data 标识清孤儿，
Harness 只连本次构建的测试二进制的调试口，绝不连用户正在使用的实例。若 single-instance
插件先落地，本脚本的「先清后启」即为逃逸口：无需改产品代码，仍保证独占。
三重护栏：构建期挑空闲端口（跳过 9222）→ 启动前端口已 LISTEN 则 exit 2 拒绝 →
CDP 就绪后校验监听进程命令行带 `com.buddyx.app`。publish 二进制默认不开调试口。

## 人工项

解锁前台会话连绿 3 轮、锁屏下 exit 2 不出数，需在有桌面会话的机器上手跑；
CI / 无人值守环境不伪造这两项结果。
