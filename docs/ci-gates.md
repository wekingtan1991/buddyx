# 门禁与 CI（票 #5 / 0d 基线）

三件事在这里说清楚：**本地能跑什么、CI 会拦什么、为什么有些数字只在本地算数**。
性能预算的定义以 [ADR-0005](adr/0005-性能预算-重校准.md) 为准，本文只讲怎么执行。

## 1. 三层门禁

| 层   | 触发           | 内容                                                                                  | 目标耗时         |
| ---- | -------------- | ------------------------------------------------------------------------------------- | ---------------- |
| 内环 | 写码中         | `cargo check` / `pnpm typecheck`                                                      | 秒级             |
| 守门 | `git commit`   | prettier --write + rustfmt（只碰 staged 文件）                                        | 秒级（实测 ~4s） |
| 守门 | `git push`     | eslint（类型感知）+ `pnpm typecheck` + `pnpm lint:rust`                               | 十秒级           |
| CI   | PR / push main | lint / test / build / perf-smoke 四 required + fps-observe（帧率非阻塞观测，票 #245） | 分钟级           |

**为什么 eslint 不在 pre-commit**：带类型信息的 ESLint 每次启动都要构建 TS program，
本机实测单文件 10s+、整仓 16s——光它就超过「钩子 10 秒」的红线。所以 pre-commit 只做
纯格式化的 staged 检查，代码规则前移到 pre-push，最终由 PR CI 的 required check 兜底。

全量测试（`pnpm test`、`cargo test`）**不在钩子里**——钩子超过 10 秒就会被绕过，留给 CI。
钩子由 `pnpm install` 自动安装（lefthook postinstall + `prepare`）；若被删掉，跑
`pnpm exec lefthook install` 恢复。改配置见 `lefthook.yml`。

```bash
pnpm lint          # eslint（含 react-hooks / React Compiler 规则）
pnpm lint:fix
pnpm format        # prettier --write
pnpm format:check
pnpm typecheck
pnpm lint:rust     # cargo fmt --check + clippy --all-targets -D warnings
```

## 2. PR CI 四道 required checks

`.github/workflows/ci.yml`，四个 job 名就是分支保护里的 required contexts：

| job          | 内容                                                               | 失败意味着                                          |
| ------------ | ------------------------------------------------------------------ | --------------------------------------------------- |
| `lint`       | eslint + prettier --check + tsc + cargo fmt + clippy `-D warnings` | 格式/规则/类型/惯用法不过关                         |
| `test`       | `pnpm test` + `cargo test`                                         | 行为或契约快照被改坏                                |
| `build`      | `pnpm tauri build --debug --no-bundle`                             | 完整打包链路（前端构建 + Rust 编译 + 资源嵌入）断了 |
| `perf-smoke` | release 构建后 `perf-check.ps1 -Mode ci`                           | 内存/冷启动出现**大幅**回归                         |

**为什么 perf-smoke 要单独做一次 release 构建**：debug 构建的内存与启动时间不代表发布形态，
拿它判预算等于自欺欺人。代价是 CI 多花几分钟，换来一个不撒谎的数字。

**为什么 CI 阈值这么松**（空闲 ≤200MB / 冷启动 ≤5s）：GitHub 共享 runner 噪声大，
紧阈值只会制造假红，然后大家开始习惯性重跑。CI 只负责"别把房子烧了"，
真实的 ≤130MB / ≤1.5s 判定在本地固定环境做（下一节）。

**为什么 vitest 的等待预算放宽到 5s/20s**（票 #181）：vitest 默认 `testTimeout: 5000`
与 `@testing-library` 默认 `asyncUtilTimeout: 1000` 是按空载机器定的。`App.split.test.tsx`
的 `tabUntil` 最多连按 60 次真实 `Tab`，慢机上实测 5083 / 5101 / 5284ms，直接撞 5s 被判红；
`waitFor` 等异步分页则常卡在 1s。表现是「每次红的用例都不一样」的假红，2026-12-06 一天内
让 4 次无关分支的 `test` job 全红。现在 `vite.config.ts` 设 `testTimeout: 20s` /
`hookTimeout: 15s`，`src/test/setup.ts` 设 `asyncUtilTimeout: 5s`——**只放宽等待，不改断言、
不加重试**。真回归照样红；重试与 flake 隔离归 #174 的 UI E2E 闭环，不要拿来骗绿。

## 3. 本地门禁与观测口径（ADR-0008 §9，票 #245 起）

**2026-12-09 用户重新拍板：美观 + 流畅优先，10 万项极限规模不再作为验收线。**
新的本地硬门禁是「1000 项 + 动画全开的滚动帧率」；内存 MB / 冷启动降为观测口径
（对外参考区间，不判门禁）；10 万项口径（`perf:check:large`、`listing_perf` 大批量
基准、三档判定）从验收线摘除——脚本与夹具保留，未来要规模验证仍可用。接口形状
断言（`src/ipc/contract.test.ts`「架构红线形状」）守住「禁一次性返回整目录」的红线，
补上硬门禁摘除后的兜底空缺。

```bash
pnpm tauri build --no-bundle     # release，首次较慢
pnpm perf:fps                    # 硬门禁：1000 项 + 动画全开，滚动帧率 p95 ≤ 刷新周期+1ms（刷新率自适应预算，CDP 真滚轮，ADR-0008 §9.1/§9.4）
pnpm perf:check                  # 观测：典型目录（1000 项夹具）空闲内存 ≤130MB（参考区间，预警 120MB）、冷启动 ≤1500ms
pnpm perf:check:large            # 观测：10 万项夹具，核心分页口径（原 150MB 架构硬上限不再是验收线）
```

**两套口径（票 #129 / ADR-0007）**：

- `core-paginated`（核心分页口径）：图标 / 缩略图取图关闭（启动参数 `--no-entry-icons`，
  前端不请求 Shell 图标但类型映射字形照常显示）；150MB 只守这条口径，继续拦全量过 IPC 的
  172MB 形态。local / nightly 的 `large` 场景走此口径。
- `full-functional`（全功能口径）：图标开启。#58 的 157.6MB 实测只作观测 / 预警，不判门禁；
  150MB 不再是该口径的承诺，禁止宣称「图标开启下也只有 150MB」。typical 场景与 `ci` 模式
  启动参数保持不变。
- 结果 JSON 与 nightly 基线记 `scenario` + `metricScope` + `entryIconsEnabled` + `launchArgs`；
  跨 scenario / metricScope / runner 不可比。nightly 遇到不可比 / 基线缺失 / 超期
  （`measuredAt` 超过 `-BaselineMaxAgeDays`，默认 30 天）直接判失败（#135），不再只记 NOTE——
  相对判定必须真实生效，旧口径基线留着只会让它永远不执行。`-WriteBaseline` 重刷时豁免不可比，
  否则刷不出第一条可比基线。

口径与夹具（票 #72）：

- 应用用 `--open <夹具目录>` 启动，量的是真实目录，不是空窗口。
- **典型夹具**：1000 项，缺省就地生成到 `%LOCALAPPDATA%\BuddyX\perf-fixtures\typical-1000`
  （含 20 张 PNG / 5 个 exe，CI 也走这条路径，不需要提前准备）。
- **10 万项夹具**：不入库，必须显式指定：

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/new-fixture.ps1 `
    -Profile large -Path D:\perf-fixture-100k -Images 300 -Executables 50
  $env:BUDDYX_PERF_LARGE_DIR = "D:\perf-fixture-100k"
  ```

  也可以用 `-FixturePath` 单次指定。脚本会核对条目数（idle ≥100 / large ≥50000），
  防止误指一个空目录把预算「测」过去。

- **空闲内存** = 主进程 + 全部 WebView2 子进程的 `WorkingSetPrivate` 之和（任务管理器「专用工作集」），
  窗口静置 10s 后连采 **5 次**取中位数；WMI 取值，与系统语言无关。
- **抗抖动（#89）**：任一采样偏离中位 >30% 就补采 3 次；补完仍离散 → 判测量失败（退出码 2），
  不给结论。3 次取中位太脆——实测遇到过一次 `254.8 / 255.6 / 161.6`，两票被同一波瞬时膨胀
  污染，中位被拖到 255 直接假红。
- **组成断言（#89）**：树内必须恰好 1 个 `browser`、至少各 1 个 `gpu-process` / `renderer`，
  总数 ≤9；否则判测量失败。缺 GPU 说明渲染走了软栈（量级完全不同），多出来的进程说明树里
  混进了别人的实例——两种情况下总和都不是「单窗口真实占用」。
- **同时记录提交内存**（`PrivateBytes`）：工作集会被系统裁剪、提交内存不会。两者对不上时，
  说明数字是「被裁小的」，不是「真省了」。判据仍是工作集，提交内存只做交叉校验。
- **逐采样留痕（#131）**：每次采样按**原始顺序**落一条到结果 JSON 的 `samples[]`，并同步打印到日志。
  字段含 `index` / `timestamp` / `metricScope` / `rootIds` / `rootCount` / `treeIds` / `treeCount` /
  `composition{browser,gpu,renderer,total}` / `workingSetPrivateMb` / `commitPrivateBytesMb` /
  `windowState{status,isVisible,isMinimized,isForeground,suspicious,reasons}` / `suspicious` / `reasons`。
  离散度提示与最终摘要也按原始顺序打印——排序会抹掉时序，双峰样本无法定位是哪一次出的问题。
- **采样对象突变即失败（#131）**：任一采样 `rootCount != 1` 直接退出码 2，并指出「第 N 次采样 root=2，
  疑似第二个 BuddyX 实例」，不再笼统报离散度；进程组成相对首采样变化时，local 也立即退出码 2
  并给出前后组成，ci / nightly 因 runner 组成天然波动只记 WARN、标可疑并照常出数。
- **窗口状态（#131）**：用 Win32 `IsWindowVisible` / `IsIconic` / `GetForegroundWindow` 判定主窗口的
  `visible` / `minimized` / `hidden` / `no-window` / `unknown`，最小化或不可见的样本标可疑，
  汇总 WARN 列出序号。被其他窗口遮挡无法可靠检测，只提示不判定；窗口状态不改任何阈值，
  也不替代 ADR-0006 的锁屏守卫。
- **自测**（不启应用、秒级，已接在 CI `perf-smoke` job 末尾）：`tools/perf/verify-sampling-observability.ps1`
  验 root=0 / root=2 / 组成变化的判定（#131），`tools/perf/verify-tree-composition.ps1` 守 #122 的
  NOTE 不污染返回值回归，`tools/perf/verify-perf-integrity.ps1` 验 #135 的夹具返回类型 /
  `--open` 落地 / 基线不可比 / `-Force` 路径白名单。三者都用 AST 抽取真实函数，不与实现漂移。
- **冷启动** = 进程启动到主窗口句柄出现的毫秒数，50ms 轮询。
- 测量前确定性清理：杀本进程 + 按 `com.buddyx.app` 标识清孤儿 WebView2，避免上一次的残留污染下一次。
- 多实例、窗口 20s 不出现 → 直接判测量失败（退出码 2），不给可疑数字。
- **必须在解锁的前台会话下测**：锁屏时 WebView2 不完成页面加载、工作集被系统裁剪，同夹具
  同一份 exe 实测 143.4MB → 95.7MB（主进程提交内存 18.8MB → 4.3MB，目录快照根本没建）。
  这不是「应用变轻了」，是「越锁越省内存」。脚本检测到 `LogonUI` 在跑就拒绝出数（退出码 2）；
  `-IgnoreSessionLock` 只用于排查，其结果不得作为门禁结论。
- **文件夹切换 p95** 是独立的本地基准测试，不进 CI（票 #282 起默认**不编译**）：

  ```powershell
  $env:BUDDYX_PERF_LARGE_DIR = "D:\perf-fixture-100k"
  cargo test --release --features perf-bench --manifest-path src-tauri/Cargo.toml --test listing_perf -- --ignored --nocapture
  ```

  冷 = 新服务首扫（扫描 + 排序 + 指纹），热 = 缓存命中翻页，各 20 次取 p95；
  超 ADR-0005 的 150ms 直接断言失败。**必须带 `--release`**：debug 构建同夹具实测
  慢 6 倍以上（cold p95 624ms vs 92ms），测试自身会拒绝在 debug 下出数。

- **大批量 IO 基准默认不编译**（票 #282）：`copy_bench` / `undo_perf` /
  `listing_perf` 三个 test target 都带 `required-features = ["perf-bench"]`。
  默认 `cargo test` 与 CI 都不会编译或运行它们；显式 `--test <name>` 而没开
  feature 时 cargo 直接报错，不会静默 0 tests。**只由 owner 显式下令时手动跑**，
  agent 不自主触发：

  ```powershell
  # 一次约 14 GiB 写盘（大文件复制）——先确认确实需要这组数据
  cargo test --release --features perf-bench --manifest-path src-tauri/Cargo.toml `
    --test copy_bench -- --ignored --nocapture
  ```

  单个基准可能一次写 14 GiB、或造 10 万文件并全部推进回收站（#97 事故）；
  跑前确认空闲空间，跑后用 `tools/perf/clean-test-trash.ps1 -Apply` 收尾。

大规模测试在回收站留下残留时（#97 守卫被安全软件拦截、或更早的历史遗留），用
`tools/perf/clean-test-trash.ps1` 清理：默认 dry-run 只列出命中条目，加 `-Apply`
才真删（票 #98 / #285，本地工具，不进 CI）。

白名单覆盖 `src-tauri/tests/` 下所有会真删进回收站的夹具（`buddyx-perf-*`、
`buddyx-undo-*`、`buddyx-guard-*`，以及 `%TEMP%\.tmp*\f####.txt` 这类 chunk
删除夹具）；`target/`、`node_modules/`、`.git/` 下的旧文件按构建产物分类跳过，
构建工具「删旧建新」的痕迹不归这个脚本管。规则正确性用 `-SelfTest` 单独验证
（12 个样本，判定逻辑不依赖回收站权限，火绒环境也能跑）。

退出码：`0` 正常；`1` `-Apply` 有条目删失败；`2` 有疑似夹具在 `buddyx-` 前缀
之外没进白名单。

退出码：`0` 通过 / `1` 超阈值 / `2` 测量失败（含采样对象突变：root≠1 / 组成变化）/ `3` 场景或夹具不可用。

结果落 JSON 用 `-ResultJsonPath perf-local.json`。

### 构建目标目录（`CARGO_TARGET_DIR`，票 #219）

**唯一口径：只认用户级持久变量，禁止任何 per-session 覆盖。**

- 本机把 `CARGO_TARGET_DIR` 设成用户级（`HKCU\Environment`）持久变量指向独立盘；所有脚本都是
  「有该变量就跟随，没有就走默认 `src-tauri/target`」，于是 CI（无此变量）与本地（有此变量）
  共用同一套代码，不需要为环境分叉。手工要换 exe 用 `-ExePath`，**不要**去改环境变量。
- **禁止的写法**（脚本、文档示例、会话命令里都不许出现）：

  ```powershell
  $env:CARGO_TARGET_DIR = "E:\rust\targets\session-42"  # 会话内覆盖 → 长出一棵没人回收的树
  CARGO_TARGET_DIR=./target cargo test                   # 同上
  ```

  理由不是洁癖：#219 实测同一条流水线上躺着三份重复 target（`src-tauri\target` 3.2→10 GB、
  `.scratch\cargo-target` 994 MB、`.scratch\cargo-target-check` 2.7 GB），覆盖出来的树没有归属、
  没人负责回收。要隔离就得有归属（见下一条）。

- **IDE 也要吃这条口径**：长期挂着的 VSCode / rust-analyzer 进程不会感知后来设置的变量，会闷头
  往 `src-tauri/target` 写——#219 里那棵树两天内从 3.2 GB 长到 10 GB 就是这么来的。改完变量
  **重启 IDE**，或在设置里显式指定 `rust-analyzer.cargo.targetDir`。
- **确需隔离**（并行构建、A-B 对照测量）时，目标必须落在 `.scratch/<票号>-<用途>/target`，
  **收口即删**；不许留在仓库内（`src-tauri/target` 是默认路径，不算隔离产物），也不许落在盘符根。
- 不在 `.cargo/config.toml` 写 `target-dir`：那会把本机绝对路径带进仓库，CI 直接炸。这条纪律
  只能靠文档 + 清理工具守，不靠配置——所以下面这条兜底是必需的。
- **复发兜底**：`tools/dev/clean-temp.ps1` 把 `src-tauri/target` 归入「可重建缓存」，只有显式
  给 `-OlderThanDays N` 且无进程占用才删；默认 dry-run 只报告。别指望「删了一次就不会再长」。

## 4. 夜间基准（相对比较，不设绝对阈值）

`.github/workflows/perf-nightly.yml`，每天 02:00（Asia/Shanghai）在 `windows-latest` 上：

1. release 构建；
2. `perf-check.ps1 -Mode nightly`，与 `tools/perf/baseline.ci.json` 比；
3. 空闲内存回退 >80%、冷启动回退 >200%（3 倍）→ job 失败。

阈值为什么这么松——这是实测出来的，不是拍脑袋：同一份代码、同一类 runner，
两次运行分别量到 **66.6MB / 7 进程** 和 **105.5MB / 11 进程**，差 58%。WebView2 在
共享 runner 上会因 GPU 进程/utility 进程的有无而大幅波动，这个噪声比任何真实回归都大。
所以夜间只当**趋势金丝雀**：抓得住"内存翻倍"这种事故，抓不住 20% 的劣化。
真实判定永远在本地固定环境（≤130MB / ≤1.5s）。

基线文件里记的是**环境类别**（`ci/Windows` vs `local`），不是具体 runner 名——
托管 runner 的名字每次都不同，拿它做相等判断等于永远不等。nightly 恒在 CI runner 上跑、
基线也必须是同类 runner 的产物；若基线 runner 与当前不符（例如误把 `local` 数据提交成基线），
说明来源错误，nightly 判失败（#135），`-WriteBaseline` 同样拒绝用本地数据覆盖 CI 基线。
本地 `perf:check` 与 CI 基线之间的数字差异（本地 521ms vs CI 123ms 那种）只作参考记录、
不判失败——那是环境差异，不是回归。

基线同时记 **scenario**（`idle-typical` / `large-100k`）与 **metricScope**
（`core-paginated` / `full-functional`）。夹具、口径或开关一变，旧基线的数字就不再可比，
nightly 会直接判失败（#135）——所以换夹具或切换口径后必须重测基线，别拿旧数字判回归。
当前基线由 #135 用 `idle-typical` / `full-functional` 口径重刷，带 `metricScope` 字段。

基线必须是**同类 runner 的产物**，否则比较没有意义。建立/刷新基线的流程：

```text
Actions → Perf Nightly → Run workflow → update_baseline = true
→ 下载 artifact（含 tools/perf/baseline.ci.json）
→ 人工提交该文件（chore(ci): 刷新性能基线）
```

基线缺失 / 不可比 / 超期时 nightly 判失败并打印原因（#135）——相对判定不能形同虚设；
只有 `-WriteBaseline` 重刷那一次豁免，用于产出第一条可比基线。

## 5. 供应链

`.github/workflows/supply-chain.yml`（每周一 + 依赖锁文件变更时）：

- `pnpm audit`（判定线 `audit.level: high` 写在 `pnpm-workspace.yaml`，本地与 CI 同一套）
- `cargo audit --file src-tauri/Cargo.lock`
- Dependabot（`.github/dependabot.yml`）：npm / cargo / actions 三路，每周一提 PR，只提不合。

漏洞巡检**不进 PR 阻塞路径**：advisory 会随时间变化，今天绿的代码明天可能因新披露而红，
卡 PR 只会逼人绕过门禁。发现高危就开票升级。

## 6. main 分支保护

- 禁直推（含 admin），只能走 PR；
- required checks：`lint` / `test` / `build` / `perf-smoke` 全绿；
- 单人期不要求 approve（checks-only），有协作者后再加。

紧急情况（CI 本身挂了、要修门禁）：临时在 GitHub 设置里关掉对应 required check 或放宽保护，
修完立刻恢复，并在 PR 里写清楚原因。**不要**用 `--force` 直推掩盖问题。

## 7. 已知取舍

- `pnpm lint:rust` 与 CI 的 clippy 都跑整 crate，不是"只跑 staged"——clippy 没有可靠的
  单文件模式，增量缓存后本地是秒级。
- WMI 采样在极慢的机器上可能拖慢 1–2 秒；CI 只采 3 次，可接受。
- 性能数字跨机器不可比。换 CPU / 换 WebView2 版本后，基线要重测，不要拿旧数字吓自己。
- **回收站/撤销集成测试（`undo_and_trash.rs`）依赖真实回收站**，且 `IFileOperation`
  是进程级共享的 Shell 资源：2026-11-30 CI 实测并发跑多个真实回收站用例时，部分调用
  返回 S_OK 却没有删除（串行跑必过）。四条真实回收站用例用进程内互斥串行执行，
  断言同时带上 `outcome`——若再现，日志能区分「没删」（`IoError`/仍在盘上）与
  「找不回」（`NOT_IN_TRASH`）。
- **托管 runner 的 `TEMP` 可能是 8.3 短名**（`C:\Users\RUNNER~1\…`），而回收站 `$I`
  记录的是长名。`locate()` 以「父目录 canonicalize + 文件名」做路径形态归一，
  8.3 / verbatim 都能命中（有单测）；否则撤销会把刚删的文件误报成「回收站里找不到」。

## 8. 发布链（Release，票 #199）

`.github/workflows/release.yml` 管「包能不能发」；真机「装上升级后能不能起来」归 #202，两段都要有。

**触发**：

- `push` tag `v*` → 完整链（build + publish）。
- `workflow_dispatch` 三档：`dry-run`（构建 + 校验 + `latest.json` 预览，不创建 Release）、`stage`（上传 draft，不翻 feed）、`publish-only`（复用已有 draft 资产，只重跑发布 / 翻 feed）。

**顺序（不可调换）**：

1. `prepare`：tag 与 `package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` 三处版本一致（`tools/release/check-version.mjs`）；git-cliff `--latest` 生成唯一一份 notes。
2. `build`（windows-latest）：`pnpm tauri build --ci` 产 NSIS `-setup.exe` 与 `.sig`；`tools/release/verify-release-artifacts.ps1` 做硬校验：
   - 缺 `.sig` / 空文件 / 体积异常 → 红；
   - 安装包文件名版本与 tag 不一致 → 红；
   - `.sig` 用 `tauri.conf.json` 公钥验签不过 / keyId 不符 → 红；
   - 发布二进制在**没有 vite（1420 端口空闲）**的环境里必须渲染出真实界面，Chromium 错误页（`ERR_CONNECTION_REFUSED` / `无法访问此页面`）或空白页 → 红；
   - 产出 `SHA256SUMS.txt` 与 `release-artifacts.json`。
3. `publish`：创建 **draft** → 上传资产 → 回读 SHA256 → notes 与 Release body 逐字一致（`compare-notes.mjs`）→ **最后一步** `gh release edit --draft=false --latest` 翻 feed；翻完用 `compare-latest-json.mjs` 比对 `releases/latest/download/latest.json`，并确认安装包 URL 可下载（HTTP 200）。

`releases/latest` 只解析非 draft / 非 prerelease 的 Release，所以 draft 阶段对已装用户不可见；中途失败最多留下 draft。重跑恢复：

```bash
gh workflow run release.yml --ref main -f tag=v0.1.1 -f mode=publish-only
```

**密钥**：`TAURI_SIGNING_PRIVATE_KEY`（base64 私钥文件内容）进 GitHub Secrets；当前密钥无密码，故 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 可不配。托管与离线备份记录见 `docs/reports/release-key-custody.md`，决策见 ADR-0004。私钥不得出现在日志 / artifact / job summary。

**版本 / tag**：只接受稳定 `vX.Y.Z`；发版前三处版本一起改，`node tools/release/check-version.mjs --tag vX.Y.Z` 必须通过。首个发布 tag 为 `v0.1.1`。

**本地可先跑的门禁**（不需要 GitHub）：

```powershell
# 1) gate 负例自测（缺 .sig / 空文件 / 版本不符 / keyId 不符 / 通过路径）
./tools/release/verify-release-artifacts.ps1 -SelfTest

# 2) 页面判定自测（真实 UI / 错误页 / 空白 / 元素过少）
./tools/release/verify-release-binary.ps1 -SelfTest

# 3) 对本地构建产物做完整校验（需先把 1420 上的 vite 停掉）
pnpm tauri build --ci   # 需 TAURI_SIGNING_PRIVATE_KEY
./tools/release/verify-release-artifacts.ps1 `
  -Tag v0.1.1 `
  -SetupPath src-tauri/target/release/bundle/nsis/BuddyX_0.1.1_x64-setup.exe `
  -SignaturePath src-tauri/target/release/bundle/nsis/BuddyX_0.1.1_x64-setup.exe.sig `
  -ExePath src-tauri/target/release/buddyx.exe
```

发布链**不替代** PR 的四道 required checks；tag 只能打在四道全绿的 main 上。发布链也不降低 / 不绕过性能门禁。

## 9. UI 真机验证（ci-e2e job，票 #174）

`ui-e2e` job（ci.yml）：功能 UI E2E 全量套在 windows-latest 真跑——harness 经
`chromium.connectOverCDP` 连应用自带 WebView2，**不下载任何浏览器**（job 里没有
`playwright install`，也不需要）。与 fps-observe 同一构建链：先发布形态、再烘焙
CDP 测试二进制（调试口构建期注入，发布二进制零改动）。

- **先非 required**：跑稳后再议提 required（归票 #176 拍板），不阻塞合并。
- **无量化性能 / fps / 像素断言**：ADR-0005 / ADR-0006 口径不变，帧率仍归
  fps-observe（观测）与本地 `pnpm perf:fps`（硬门禁）。
- **workers=1 串行**：harness 单实例逐用例执行。真回收站 IFileOperation 并发
  S_OK 却不删除的先例见 §7，cargo 侧测试本就串行互斥，这里沿用同一纪律。
- **机器可读判定**：result.json（checks[]，status = pass / fail / skip / flaky）
  - 退出码 0 / 1 / 2。dispatcher 与实现 agent 按码分支，不读散文。
- **flake 自动闭环**：harness `--retry 1` 对失败用例**原位重试一次**（同一应用、
  同一用例、直接重跑）。转绿记 `status=flaky`——**不判红**，`ci-ticket.mjs`
  自动开 / 追跟踪票（标题 `ui-e2e flake: <用例>`，重复观测追加评论不去重开票，
  一次跑 flake 超过 3 条并一张汇总票）；人只定优先级。重试仍败才是 fail 判红，
  trace + 截图随 artifact 上传。判定链路本身每跑先 `--self-test` 演练（不触
  网络）；本地想看载荷用 `--dry-run`，本地检出 flaky 不加开关直接拒绝开票。
- **耗时口径**：≤5min 指 **E2E suite 阶段**（PR #318 同构 run 实测 ~16s，7 用例
  全 pass）；job 总时长由两道 tauri 构建主导，随 rust-cache 命中浮动（热缓存
  实测 ~8min，冷缓存更久），超时兜底 45min。缓存差异如实记录，不拿构建时长
  冒充 suite 时长。
- **本地**：`pnpm test:ui` 仍可用（含 `--retry`），但 UI E2E 不再是合并前置的
  人工项——「解锁本机守前台」从功能验证路径移除，本地只留 perf 敏感项
  （perf:check / perf:fps，ADR-0006）。
