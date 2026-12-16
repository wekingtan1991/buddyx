# UI 真机验证 harness（票 #171；功能夹具 / 隔离 / 红线机器断言见票 #173；CI 与 flake 闭环见票 #174）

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
- WebView2 运行时；典型夹具缺省就地生成到 `%LOCALAPPDATA%\BuddyX\perf-fixtures\typical-500`
  （与 perf-check 同一份，500 项，门禁夹具 ≤500 见票 #363），也可用 `--fixture` 指定。
- Playwright 只用来连接 CDP，不需要 `playwright install` 下载浏览器。

## 运行

```bash
pnpm test:ui                       # 复用 manifest 的测试二进制；产物落 .scratch/ui-e2e/
pnpm test:ui:build                 # 只重建测试二进制（挑空闲端口、跳过 9222）
pnpm test:ui -- --build            # 强制重建后再跑
pnpm test:ui -- --build-port 9333  # 重建时偏好端口；被占则自动另挑
pnpm test:ui -- --fixture D:\fixtures\typical-500
pnpm test:ui -- --shuffle --repeat 2   # 乱序两轮隔离验收（票 #173）
pnpm test:ui -- --retry 1          # 失败用例原位重试一次；转绿记 flaky（票 #174）
node tools/ui-e2e/ci-ticket.mjs --self-test   # flake 判定链路自检（不触网络）
pnpm test:ui:verify                # 契约自检：不启应用，任意环境可跑
```

其他选项：`--artifacts <dir>`、`--result-json <path>`、`--help`。
端口由构建期烘焙，运行时不接受 `--port` 覆盖（避免连错实例）。

@local 用例（`large-dir-options-bounded`）需先备好 10 万项夹具并配环境（large 生成档
已退役，票 #363；规模探针用 custom 档现做现删，跑完即删）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 `
  -Profile custom -Count 100000 -Path "$env:LOCALAPPDATA\BuddyX\perf-fixtures\large-100000"
$env:BUDDYX_PERF_LARGE_DIR = "$env:LOCALAPPDATA\BuddyX\perf-fixtures\large-100000"
pnpm test:ui
```

结构形状夹具（嵌套 / unicode / 只读 / 隐藏 / junction / 权限拒绝子目录，票 #173）
供人工冒烟与后续场景扩面（#175）复用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 `
  -Profile functional -Path "$env:LOCALAPPDATA\BuddyX\perf-fixtures\functional-1"
```

functional 档固定 8 个顶层条目，不接受 `-Count/-Images/-Executables`；
拒读子目录（denied-拒绝）用 `icacls /deny` 实现，`-Force` 重建前会先摘 junction、
重置 ACL 再递归删除。

## 十三条 smoke（#173 红线机器断言；#175 P0 场景扩面）

1. `typical-500-rows`：面包屑指向 `typical-500`，虚拟列表渲染出 `[role="option"]`。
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
6. `filter-request-backend-paginated`（票 #173 spec ① / 票 #14 红线）：在隔离夹具
   （`perf-fixtures/ui-e2e-case-filter`，550 个 ASCII 名普通文件 + 5 个含「量子」
   的文件 + 普通嵌套子目录）经 FilterBox（`role="searchbox"`）真输入过滤词。
   550 > `MAX_PAGE_SIZE`(500)，未过滤首窗里没有匹配项——DOM 恰出 5 行且逐行含
   匹配词 = 过滤在后端完成的强证明（前端对已取窗口本地筛必然一行都出不来）；
   嵌套普通文件出现即递归泄漏。录包器可用时追加请求侧断言（payload.filter /
   page.limit 有界）。finally 清过滤词、回夹具、删隔离目录。
7. `large-dir-options-bounded`（票 #173 spec ③，**@local**）：`BUDDYX_PERF_LARGE_DIR`
   指向 large-100000 时导航进去断言 `role=option` 总数 ≤ `MAX_PAGE_SIZE`(500)
   ——「前端只持可见窗口」的可观察判据。环境未配置时 **skip**（中性结果，不判红）：
   CI 没有 10 万项夹具自动跳过，本地配置后运行。

票 #175 P0 扩面（守点登记见 #175 票评论）：

8. `rename-and-undo`：F2 行内改名（Node 侧以文件系统为真相核对新旧名落盘）→
   Ctrl+Z 反向改名还原（ADR-0003 rename 撤销语义）。
9. `delete-recycle-undo`：隔离目录放两个文件、Delete 删行 0（删空会把 listbox
   整体卸载成空态面板，撤销键打不进 undoLast——首跑 CI 实证）；Ctrl+Z 前先读
   回收站 `$I` 元数据核验文件真进了回收站（布局与 Rust trash.rs 同源），本机
   回收站未启用（Shell 落成永久删除，ADR-0003：不入撤销栈）时如实 skip；
   核验通过后 Ctrl+Z 从回收站还原，fs 核对原路径。harness 单实例串行，满足
   真回收站纪律。
10. `watch-realtime-appears-disappears`：在隔离小目录（2 个锚点文件）里 Node fs
    建文件 → 行自动出现、删文件 → 行自动消失；全程不发 Ctrl+R——出现/消失只能
    来自后端监听（红线「监听只声明 DirTarget」），watch 断了本用例必红。不在
    夹具根做：虚拟列表只渲染可见窗口，500 项里新文件的行按排序落在窗口外。
11. `error-state-denied-and-missing`：不存在目录 → 地址栏行内 `role=alert`
    （不发生导航、面包屑不动）；拒读目录（用例内 `icacls /deny` RD，finally
    `/reset` 复位）→ 整页 `[data-status="loadFailed"]` + 顶部 ErrorBanner。
12. `i18n-switch-live-render`：顶栏原生 select 切语言 → 列表 `aria-label` 与
    `<html lang>` 即时翻转，跑完恢复原语言（偏好写 settings.json，不恢复会污染
    后续用例与真实用户设置）。
13. `layout-columns-contrast`：前 5 行 boundingBox 行高一致（`--row-height` 令牌
    36-40 档，容差 1px）；表头与首行同列 x 对齐（±1px，#93 gridTracks 基线）；
    行名文本对比度 ≥ 4.5:1（WCAG AA，有效背景沿祖先取第一个非透明值）。只用
    computed style / boundingBox，不做像素 diff（软渲染稳定，验收第 3 项口径）。

## invoke 录包器与红线扫描（票 #173）

- 录包器设计为在全部用例开跑前包一层 `window.__TAURI_INTERNALS__.invoke`，记下
  每个请求的命令名与 JSON 载荷，不改产品代码；每个用例结束冲刷一次（违规可
  归因），fps 探针之后终扫一次。应用启动期流量发生在安装前，不在扫描范围。
- **当前 tauri 注入下录包器不可用（2026-12-13 真机探针实锤）**：internals 上
  `invoke` / `postMessage` / `transformCallback` / `callbacks` / `runCallback`
  全部 non-writable + non-configurable，注入脚本在建档期把传输引用收进闭包，
  普通赋值静默失败；`window.ipc`（冻结）、`window.__TAURI_INTERNALS__`（不可
  重定义）、`JSON.stringify`（不在呼叫路径）、`chrome.webview.postMessage`
  （不在呼叫路径）各层换防都拿不到传输口。因此安装带自检：装完立即调一次
  `get_undo_state`，记录没进来即判不可用——红线扫描落 **skip**（中性）+ WARN
  留痕，绝不假装全绿；未来 tauri 放开 internals 可写性时自动激活。
- 红线 spec ②：录包器可用时落伪检查 `invoke-payload-no-path`——载荷出现盘符
  （`X:\` / `X:/`）或 UNC（`\\`）即红。合法载荷只有逻辑标识（rootId / segments /
  过滤词 / 条目名）。唯一豁免：`resolve_navigation_target` 的 `input`——地址栏是
  用户键入原文，前端原样转发给 Rust 解析（红线约束前端**构造**路径，不是转发
  用户输入）。录包器不可用时该检查 skip；「过滤在后端」由过滤 spec 的 >窗口
  夹具独立证明（见第 6 条 smoke）。
- result.json 的 `ipc` 节：`recorder`（active/unavailable）、
  `recorderUnavailableReason`、`invokeRecords`（扫过的请求数）与 `pathViolations`
  （违规样本，含用例名 / 载荷位置 / 80 字符样本）。

## 隔离模型与乱序验收（票 #173）

- worker 级启一次应用；需要隔离目录的用例在夹具同卷造独立兄弟目录
  （`ui-e2e-case-*`），用例内经地址栏导航到位、finally 导航回夹具并删除目录
  （恢复失败仅 WARN，不是后续用例的前提——#279 口径）。
- `--shuffle` 打乱用例顺序，`--repeat <n>` 全套连跑 n 轮；repeat>1 时用例名带
  `#r<轮>` 后缀（截图 / trace / result 归因互不覆盖）。隔离验收口径：
  `--shuffle --repeat 2` 两轮乱序连跑全绿。

等待一律 `locator` / `expect.poll`，harness 内没有 sleep 式等待；session.ps1 中的
`Start-Sleep` 只出现在带上限注释的孤儿清理与 CDP 就绪轮询里（perf-check 同口径）。

## CI 与 flake 自动闭环（票 #174）

- ci.yml `ui-e2e` job（先非 required，提 required 归票 #176 拍板）：windows-latest
  真启应用，connectOverCDP 连自带 WebView2，**不下载任何浏览器**；workers=1 串行；
  不含量化性能 / fps / 像素断言（ADR-0005/0006 口径不变）。完整口径见
  `docs/ci-gates.md` §9。
- `--retry <n>`：失败用例**原位重试**（同一应用、同一用例直接重跑）。转绿记
  `status=flaky`——不判红（verdict 增 `flaky` 数组，与 smoke 失败集分离，均不进
  退出码）；重试仍败才是 fail。失败证据：首败用规范名（`<case>.png` /
  `<case>-trace.zip`，flaky 时它就是首败现场），重试后再败带 `#a<次>` 后缀保留；
  trace 停后自动重启，重试与后续用例仍有自己的 trace。
- `ci-ticket.mjs`：读 result.json 的 flaky 条目自动开 / 追 GitHub 跟踪票
  （标题 `ui-e2e flake: <用例>`，同用例重复观测追加评论不开新票；一次 >3 条并成
  汇总票），人只定优先级。CI 里每次跑先 `--self-test` 演练判定链路（不触网络、
  不启应用）；本地检到 flaky 默认拒绝自动开票，`--dry-run` 只打印载荷。

## 退出码与产物

`0` 通过（含 flaky：重试转绿按通过计，warnings 留痕）/ `1` smoke 红 / `2` 测量
失败（锁屏、启动失败、CDP 不可用；session 的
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

- 功能全量套自票 #174 起在 CI `ui-e2e` job 真跑（真 WebView2，runner 实证 exit 0
  全 pass），不再依赖「解锁本机守前台」；本地 `pnpm test:ui` 仍可用，但非合并前置。
- 仍属人工（agent 不代跑）：`pnpm perf:check` / `pnpm perf:fps` 需解锁、窗口可见的
  前台会话（ADR-0006：锁屏下 session 直接 exit 2 不出数，数字无效）；#171 时代的
  「前台连绿 3 轮 / 锁屏 exit 2」验收结论以当期手工记录为准，CI 不伪造。
