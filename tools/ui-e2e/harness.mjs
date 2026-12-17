/* global process, performance, requestAnimationFrame, setTimeout, window, document, getComputedStyle */
// 票 #171：把一次性 CDP 探针升格为常驻 harness —— 真 WebView2 + 真 Rust 后端 + 真输入。
// 会话前置（锁屏守卫、孤儿清理、调试口激活）在 session.ps1；本文件只做连接与断言。
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const SESSION_SCRIPT = join(HERE, "session.ps1");
const BUILD_SCRIPT = join(HERE, "build-cdp-bin.mjs");
const BUILD_DIR = join(REPO_ROOT, ".scratch", "ui-e2e", "cdp-build");
const MANIFEST_PATH = join(BUILD_DIR, "manifest.json");
const DEFAULT_ARTIFACTS = join(REPO_ROOT, ".scratch", "ui-e2e");

// 票 #173：MAX_PAGE_SIZE=500 与 src/ipc/contract.ts / Rust contract::MAX_PAGE_SIZE
// 同源（契约快照测试守两侧一致；harness 在 tools/ 不 import TS，这里镜像）。
const IPC_MAX_PAGE_SIZE = 500;
// 过滤 spec（票 #14 红线）用词：隔离夹具里造 5 个含此词的顶层文件 + 550 个不含的
// 普通文件。550 > MAX_PAGE_SIZE(500) 是关键：未过滤的首窗只装得下 ASCII 名（排序
// 在 CJK 之前），5 个匹配项全部落在首窗之外——若过滤发生在前端（对已取窗口做
// 本地筛），DOM 一行都出不来；恰出 5 行 = 过滤在后端完成的强证明。
const FILTER_WORD = "量子";
const FILTER_MATCH_FILES = 5;
const FILTER_PLAIN_FILES = 550;

const EXIT_OK = 0;
const EXIT_RED = 1;
const EXIT_MEASUREMENT_FAILED = 2;

// i18n 断言辅助：双语 bundle 各读一份，断言按 key 取值、正则按「或」拼。
// 跨 smoke 复用（pane-drag / row-enter 都靠地址栏导航，用同一套定位）。
const I18N_BUNDLES = ["zh-CN", "en-US"].map((locale) =>
  JSON.parse(readFileSync(join(REPO_ROOT, `src/i18n/locales/${locale}.json`), "utf8")),
);
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const labels = (key) => {
  const values = I18N_BUNDLES.map((bundle) =>
    key.split(".").reduce((node, part) => (node == null ? node : node[part]), bundle),
  ).filter((value) => typeof value === "string" && value.length > 0);
  if (values.length === 0) {
    throw new Error(`i18n key 缺失：${key}`);
  }
  return values;
};
const nameOr = (values) => new RegExp(`^(${values.map(escapeRegex).join("|")})$`);

/** 票 #173：用例主动跳过（@local 用例缺环境时）。skip 是中性结果，不判红。 */
class SkipCheck extends Error {}

/**
 * 票 #173 隔离模型：每用例开工前地址栏导航复位到夹具目录。
 * 不依赖前一个用例的清理是否成功（#279 口径的推广）——乱序 / 多轮连跑时
 * 任何用例都可能把视图留在别的目录，这是「顺序打乱仍绿」的前提。
 */
async function navigateToFixtureFirst(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  // 聚焦列表是尽力而为：目录可能正处在空 / 加载失败态，listbox 已被状态面板
  // 取代（首跑 CI 实证：删空目录会把列表整体卸载，从这里开始的 focus 超时把
  // 后续全部用例连锁拖死）。Ctrl+L 是窗口级键（keyboard.ts 先于文本控件判断），
  // 地址栏导航链路不依赖列表在场。
  await page
    .locator('[role="listbox"]')
    .first()
    .focus()
    .catch(() => {});
  const session = await page.context().newCDPSession(page);
  try {
    await submitAddressBarPath(page, session, fixtureDir);
    const location = page.locator('[aria-current="location"]').first();
    await expect
      .poll(() => location.textContent(), {
        timeout: 15000,
        message: "前置导航未回到夹具目录",
      })
      .toContain(fixtureDir.split(/[\\/]/).pop());
  } finally {
    await session.detach().catch(() => {});
  }
}

// 地址栏草稿是否处于「整段被选中」——focus/select effect 落地的可观察判据。
const addressFullySelected = (input) =>
  input.selectionStart === 0 && input.selectionEnd === input.value.length && input.value.length > 0;

/**
 * 票 #279：地址栏导航的输入段——Ctrl+L → 等全选落地 → insertText → 校验草稿 → Enter。
 *
 * AddressBar 的 focus()+select() 由 React effect 异步落地（AddressBar.tsx:42-47）。
 * 旧 smoke 在 textbox 可见后立即 insertText，与 select() 赛跑：select 晚到时路径被
 * 插到原文本尾部，提交成错误目录，CI 因此出现「本地磁盘 (C:)」等面包屑不达 WARN。
 * 这里把「全选已落地」变成输入前的确定性前提，并在 Enter 前校验草稿逐字等于目标——
 * 消除竞态而非靠重试碰运气。到达断言由调用方做（面包屑 / 栏头，各自语义不同）。
 *
 * 票 #173 补一层自愈：焦点若停在 FilterBox 一类会 stopPropagation 的输入框里
 * （票 #144 起 FilterBox 的按键不再冒泡给全局快捷键），Ctrl+L 根本到不了全局
 * handler，地址框永远不会出现——先用 locator.focus() 把焦点夺回列表再补发一次。
 */
async function submitAddressBarPath(page, session, dir) {
  const key = async (keyDef, modifiers = 0) => {
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers, ...keyDef });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...keyDef });
  };
  const sendCtrlL = () =>
    key({ key: "l", code: "KeyL", windowsVirtualKeyCode: 76, nativeVirtualKeyCode: 76 }, 2);
  const addressInput = page.getByRole("textbox", {
    name: nameOr(labels("browser.address.edit")),
  });
  await sendCtrlL();
  const appeared = await addressInput
    .waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (!appeared) {
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {});
    await sendCtrlL();
  }
  await expect(addressInput).toBeVisible({ timeout: 15000 });
  await expect
    .poll(() => addressInput.evaluate(addressFullySelected), {
      timeout: 10000,
      message: "地址栏未进入全选编辑态（focus/select effect 未落地）",
    })
    .toBe(true);
  await session.send("Input.insertText", { text: dir });
  await expect(addressInput).toHaveValue(dir, { timeout: 10000 });
  await key({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
}

const HELP = [
  "用法：node tools/ui-e2e/harness.mjs [选项]",
  "  --artifacts <dir>       trace / 截图 / session.json / result.json 输出目录",
  "  --result-json <path>    json reporter 落盘路径",
  "  --fixture <dir>         覆盖 typical-500 夹具路径",
  "  --build                 强制重新构建 CDP 测试二进制（默认复用 manifest）",
  "  --build-port <number>   重建时偏好端口；被占则自动另挑，跳过 9222",
  "  --fps <gate|observe|off>  500 项帧率探针（列表/列视图滚动 + 方向键/拖拽/拖列宽三场景，",
  "                          票 #245/#339；夹具 ≤500 见票 #363）。gate=本地硬门禁",
  "                          （预算=刷新周期+1ms 自适应，任一场景 p95 超标判红，pnpm perf:fps）；",
  "                          observe=只出报告不判红（CI 观测 job）；off=不跑（默认）",
  "  --shuffle               用例顺序随机打乱（票 #173 隔离验收：乱序仍绿=互不污染）",
  "  --repeat <n>            全套用例连跑 n 轮（n≥1，配 --shuffle 做乱序多轮验收）；",
  "                          repeat>1 时用例名带 #r<轮> 后缀，便于按轮归因",
  "  --retry <n>             失败用例原位重试 n 次（票 #174 CI 防 flake，0..=3，默认 0）；",
  "                          重试转绿记 flaky（不判红，ci-ticket.mjs 自动开跟踪票）；",
  "                          重试仍败判 fail（首败证据用规范名，重试后再败带 #a<次> 后缀）",
  "",
  "调试口端口在构建期由 build-cdp-bin.mjs 用 tauri --config 烘焙进测试二进制，",
  "运行时从 manifest 读取；端口被占会明确拒绝，绝不盲连他人实例（9222 永久跳过）。",
  "退出码：0 通过 / 1 smoke 失败 / 2 测量失败（锁屏、启动失败、CDP 不可用、端口被占）。",
  "判读口径（票 #279）：observe 模式退出码只看观测本体是否产出可信数据，smoke 失败",
  "  聚合进 result.verdict.smoke 并写 WARN、不判红；gate/off 模式维持任一失败判红。",
  "必须在解锁、窗口可见的前台会话运行；锁屏下 session.ps1 直接 exit 2，不出数。",
].join("\n");

function parseArgs(argv) {
  const options = {
    artifacts: DEFAULT_ARTIFACTS,
    resultJson: null,
    fixture: null,
    build: false,
    buildPort: null,
    fpsMode: "off",
    shuffle: false,
    repeat: 1,
    retry: 0,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--") {
      // pnpm 12 会把 `pnpm test:ui -- --build` 里的 `--` 原样透传给脚本，跳过它。
      continue;
    }
    if (flag === "--help") {
      process.stdout.write(`${HELP}\n`);
      process.exit(0);
    }
    if (flag === "--build") {
      options.build = true;
      continue;
    }
    if (flag === "--shuffle") {
      options.shuffle = true;
      continue;
    }
    if (flag === "--repeat") {
      if (!value || value.startsWith("--")) {
        throw new Error(`${flag} 缺少取值`);
      }
      const repeat = Number(value);
      if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
        throw new Error(`--repeat 需要整数 1..=20，收到：${value}`);
      }
      index += 1;
      options.repeat = repeat;
      continue;
    }
    if (flag === "--retry") {
      if (!value || value.startsWith("--")) {
        throw new Error(`${flag} 缺少取值`);
      }
      const retry = Number(value);
      if (!Number.isInteger(retry) || retry < 0 || retry > 3) {
        throw new Error(`--retry 需要整数 0..=3，收到：${value}`);
      }
      index += 1;
      options.retry = retry;
      continue;
    }
    if (["--artifacts", "--result-json", "--fixture", "--build-port"].includes(flag)) {
      if (!value || value.startsWith("--")) {
        throw new Error(`${flag} 缺少取值`);
      }
      index += 1;
      if (flag === "--artifacts") options.artifacts = value;
      if (flag === "--result-json") options.resultJson = value;
      if (flag === "--fixture") options.fixture = value;
      if (flag === "--build-port") options.buildPort = Number(value);
      continue;
    }
    if (flag === "--fps") {
      if (!value || value.startsWith("--")) {
        throw new Error(`${flag} 缺少取值`);
      }
      if (!["gate", "observe", "off"].includes(value)) {
        throw new Error(`--fps 只接受 gate / observe / off，收到：${value}`);
      }
      index += 1;
      options.fpsMode = value;
      continue;
    }
    throw new Error(`未知参数：${flag}`);
  }

  if (
    options.buildPort !== null &&
    (!Number.isInteger(options.buildPort) || options.buildPort <= 0 || options.buildPort > 65535)
  ) {
    throw new Error(`--build-port 非法：${options.buildPort}`);
  }
  options.artifacts = resolve(options.artifacts);
  options.resultJson = options.resultJson
    ? resolve(options.resultJson)
    : join(options.artifacts, "result.json");
  return options;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runPowerShell(args) {
  return spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function ensureTestBinary(options) {
  // manifest 记录构建期烘焙的 exe + 端口（端口不在运行时改）。--build 或 manifest 缺失时重建。
  let manifest = null;
  if (!options.build) {
    try {
      manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
    } catch {
      manifest = null;
    }
  }
  if (!manifest || !existsSync(manifest.exe)) {
    process.stdout.write("[ui-e2e] 未找到可用的 CDP 测试二进制，开始构建…\n");
    const buildArgs = [BUILD_SCRIPT];
    if (options.buildPort !== null) buildArgs.push("--port", String(options.buildPort));
    const build = spawnSync(process.execPath, buildArgs, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: "inherit",
    });
    if (build.status !== 0) {
      throw new Error(`CDP 测试二进制构建失败（exit ${build.status}）`);
    }
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  }
  if (!existsSync(manifest.exe)) {
    throw new Error(`manifest 指向的测试二进制不存在：${manifest.exe}`);
  }
  process.stdout.write(
    `[ui-e2e] 使用测试二进制 ${manifest.exe}，烘焙端口 ${manifest.port}（SHA256 ${manifest.testExeSha256}）\n`,
  );
  return manifest;
}

function startSession(manifest, options, sessionJsonPath) {
  const args = [
    "-File",
    SESSION_SCRIPT,
    "-SessionJsonPath",
    sessionJsonPath,
    "-Port",
    String(manifest.port),
    "-ExePath",
    manifest.exe,
    "-Configuration",
    "release",
  ];
  if (options.fixture) args.push("-FixturePath", options.fixture);

  const result = runPowerShell(args);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (output) process.stdout.write(`${output}\n`);
  return { status: result.status ?? EXIT_MEASUREMENT_FAILED, output };
}

function stopSession() {
  const result = runPowerShell(["-File", SESSION_SCRIPT, "-StopOnly"]);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (output) process.stdout.write(`${output}\n`);
  return result;
}

async function smokeTypicalRows(page, sessionInfo) {
  // 票 #173 隔离：前置导航复位，不依赖上一个用例留下的视图。
  await navigateToFixtureFirst(page, sessionInfo);
  // 夹具名进面包屑：先确认打开的是 typical-500，再确认虚拟列表真的渲染了行。
  const location = page.locator('[aria-current="location"]').first();
  await expect(location).toHaveText(/typical-500/, { timeout: 15000 });
  const listbox = page.locator('[role="listbox"]').first();
  await expect(listbox).toBeVisible({ timeout: 15000 });
  await expect
    .poll(() => listbox.locator('[role="option"][data-entry-index]').count(), {
      timeout: 15000,
      message: "typical-500 夹具未渲染出列表行",
    })
    .toBeGreaterThan(0);
}

async function smokeWheelScroll(page, sessionInfo) {
  // 票 #173 隔离：前置导航复位，保证起点是 500 项夹具而不是任何用例留下的目录。
  await navigateToFixtureFirst(page, sessionInfo);
  const listbox = page.locator('[role="listbox"]').first();
  await expect(listbox).toBeVisible({ timeout: 15000 });
  const firstRow = listbox.locator('[role="option"][data-entry-index]').first();
  await expect.poll(() => firstRow.count(), { timeout: 15000 }).toBe(1);
  const before = await firstRow.getAttribute("data-entry-index");

  await listbox.hover();
  await page.mouse.wheel(0, 1200);
  // 行 id 是虚拟索引，视口更新后首行的 data-entry-index 必然变化。
  await expect
    .poll(() => firstRow.getAttribute("data-entry-index"), {
      timeout: 10000,
      message: "滚轮滚动后视口首行未更新",
    })
    .not.toBe(before);
}

async function smokeKeyboard(page, sessionInfo) {
  // 票 #173 隔离：前置导航复位（键盘断言只在有 500 项可聚焦行的夹具里做）。
  await navigateToFixtureFirst(page, sessionInfo);
  const listbox = page.locator('[role="listbox"]').first();
  await listbox.focus();
  const before = await listbox.getAttribute("aria-activedescendant");

  // 显式走 CDP Input.dispatchKeyEvent：锁住「真键事件 → aria-activedescendant」链路，
  // 不用 page.keyboard.press 代替，避免把上层封装的语义当成真输入。
  const session = await page.context().newCDPSession(page);
  const keyEvent = {
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
  };
  try {
    await session.send("Input.dispatchKeyEvent", { ...keyEvent, type: "keyDown" });
    await session.send("Input.dispatchKeyEvent", { ...keyEvent, type: "keyUp" });
    await expect
      .poll(() => listbox.getAttribute("aria-activedescendant"), {
        timeout: 10000,
        message: "真键盘事件后 aria-activedescendant 未跟随",
      })
      .not.toBe(before);
  } finally {
    await session.detach();
  }
}

async function smokePaneDrag(page, sessionInfo) {
  // 票 203 AC5：真机跨栏移动一条。全程 CDP Input 域合成输入，锁定
  // 「pointerdown → 阈值 → 拖拽态 → 落点栏记账 → pointerup → 移动落盘」的
  // 前端指针链路（票 208 拍板 D 路线：不经 OLE/dataTransfer，票 203 根因）。
  // 目标目录用夹具同卷的兄弟目录：同 rootId 默认效果即移动（票 207 规则 1），
  // 不与夹具自身目录形成同位置静默。断言完成后把拖走的文件搬回夹具（finally，
  // 尽力而为），smoke 可重复跑而不漂移夹具。
  const fixtureDir = resolve(sessionInfo.fixture);
  const targetDir = resolve(fixtureDir, "..", "ui-e2e-drag-target");
  const restoreFixture = () => {
    try {
      if (existsSync(targetDir)) {
        for (const name of readdirSync(targetDir)) {
          copyFileSync(join(targetDir, name), join(fixtureDir, name));
        }
        rmSync(targetDir, { recursive: true, force: true });
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const session = await page.context().newCDPSession(page);
  const rawMouse = (type, point, extra = {}) =>
    session.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
  const centerOf = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const click = async (box) => {
    const point = centerOf(box);
    await rawMouse("mousePressed", point, { button: "left", buttons: 1, clickCount: 1 });
    await rawMouse("mouseReleased", point, { button: "left", buttons: 0, clickCount: 1 });
  };
  const key = async (keyDef) => {
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...keyDef });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...keyDef });
  };
  const ctrlKey = (keyDef) => key({ ...keyDef, modifiers: 2 });

  try {
    // 票 #279 前置隔离：本 smoke 自己保证起点在夹具目录，不依赖前一个 row-enter
    // smoke 的 finally 回导航（组合时序下它会超时，留下「停在 enter-target / C: 根」
    // 的现场，令本 smoke 的「起点是夹具」前提崩塌）。显式聚焦第 1 栏后稳健导航。
    const firstList = page.locator('[role="listbox"]').first();
    await firstList.focus();
    await submitAddressBarPath(page, session, fixtureDir);
    const location = page.locator('[aria-current="location"]').first();
    await expect
      .poll(() => location.textContent(), {
        timeout: 15000,
        message: "pane-drag 前置导航未回到夹具目录",
      })
      .toContain(fixtureDir.split(/[\\/]/).pop());

    // 目录列表按 aria-label 定位，避免命中侧栏等其他 listbox。
    const fileLists = () =>
      page.getByRole("listbox", { name: nameOr(labels("browser.list.label")) });
    const pane1 = fileLists().nth(0);
    const pane2 = fileLists().nth(1);
    // 栏头锚点不能系在 pane2 的 listbox 上：栏头（PaneHeader，含「活动栏」徽标）
    // 是 tabpanel 的第一个子 div、section 的兄弟——旧写法 preceding-sibling::div[1]
    // 在 #252/#253 迁移后落到列头 div（名称/修改日期…），徽标永远不会出现在那里；
    // 而且第 2 栏跳到空目标目录后 listbox 会被空态替换、整个消失（#265 第二失败点）。
    // PaneTrail 每栏恒渲染一条且不随列表空态消失，取其父级即 PaneHeader。
    const pane2Header = page.getByTestId("pane-trail").nth(1).locator("xpath=..");

    await expect
      .poll(() => pane1.locator('[role="option"][data-entry-index]').count(), {
        timeout: 15000,
        message: "拖拽前夹具列表未渲染出行",
      })
      .toBeGreaterThan(0);

    // 票 #173 隔离：同目录导航是 no-op，前一个用例（如 wheel-scroll）留下的滚动
    // 不会复位——先把列表滚回顶部、等首行回到 index 0，起手行确定，拖拽链路
    // 不依赖之前谁滚过这里（真机 r2 复现过：滚在半路时拖影不出现）。
    await pane1.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect
      .poll(
        () =>
          pane1
            .locator('[role="option"][data-entry-index]')
            .first()
            .getAttribute("data-entry-index"),
        {
          timeout: 15000,
          message: "列表未能回到顶部（首行 index ≠ 0）",
        },
      )
      .toBe("0");

    // 单栏 → 分屏走 Ctrl+\（全局键，无 locale 依赖）；持久化残留已分屏则跳过。
    if ((await fileLists().count()) === 1) {
      await ctrlKey({
        key: "\\",
        code: "Backslash",
        windowsVirtualKeyCode: 220,
        nativeVirtualKeyCode: 220,
      });
    }
    await expect
      .poll(() => fileLists().count(), { timeout: 15000, message: "分屏后应出现两栏目录列表" })
      .toBeGreaterThanOrEqual(2);

    // 点击第 2 栏任意处激活（栏容器 onMouseDown/onFocus 都走 pane.activate）。
    const pane2Box = await pane2.boundingBox();
    if (!pane2Box) {
      throw new Error("第 2 栏没有可命中区域");
    }
    await click(pane2Box);
    await expect
      .poll(() => pane2Header.textContent(), {
        timeout: 15000,
        message: "点击后第 2 栏未成为活动栏",
      })
      .toMatch(new RegExp(labels("browser.panes.active").map(escapeRegex).join("|")));

    // 第 2 栏经地址栏跳到空目标目录（共享导航输入段，含全选落地校验）。
    await submitAddressBarPath(page, session, targetDir);
    await expect
      .poll(() => pane2Header.textContent(), { timeout: 15000, message: "第 2 栏未跳到目标目录" })
      .toContain("ui-e2e-drag-target");
    await expect
      .poll(() => pane2.locator('[role="option"]').count(), {
        timeout: 15000,
        message: "目标目录应为空列表",
      })
      .toBe(0);

    // 起手：真机鼠标按下第 1 栏首行；行文本作为后续断言的凭据。
    const sourceRow = pane1.locator('[role="option"][data-entry-index]').first();
    const rowText = (await sourceRow.textContent())?.trim() ?? "";
    if (!rowText) {
      throw new Error("源行没有可断言的文本");
    }
    const rowBox = await sourceRow.boundingBox();
    if (!rowBox) {
      throw new Error("源行没有可命中区域");
    }

    // 按下 → 分段移动过阈值（拖拽态生效，自绘拖影可见）→ 松手落第 2 栏。
    const from = centerOf(rowBox);
    const to = centerOf(pane2Box);
    await rawMouse("mousePressed", from, { button: "left", buttons: 1, clickCount: 1 });
    const steps = 6;
    for (let index = 1; index <= steps; index += 1) {
      await rawMouse(
        "mouseMoved",
        {
          x: from.x + ((to.x - from.x) * index) / steps,
          y: from.y + ((to.y - from.y) * index) / steps,
        },
        { buttons: 1 },
      );
    }
    // 拖拽位移过阈值后自绘拖影应出现；不出现即 D 路线拖拽态未生效，直接红。
    await expect(page.locator('[data-pane-drag-ghost="true"]')).toBeVisible({ timeout: 10000 });
    await rawMouse("mouseReleased", to, { button: "left", buttons: 0, clickCount: 1 });

    // 落盘结果以文件系统为真相：目标目录恰好多出被拖的一项，再核对 UI 反映。
    await expect
      .poll(() => readdirSync(targetDir).length, {
        timeout: 20000,
        message: "跨栏移动未在目标目录落盘",
      })
      .toBe(1);
    const movedName = readdirSync(targetDir)[0];
    await expect
      .poll(() => pane2.locator('[role="option"]', { hasText: movedName }).count(), {
        timeout: 15000,
        message: "第 2 栏列表未反映移入的文件",
      })
      .toBe(1);
    // 移动而非复制：源栏不再有该文件（首行留在视口内，缺席可观测）。
    await expect
      .poll(() => pane1.locator('[role="option"]', { hasText: movedName }).count(), {
        timeout: 15000,
        message: "源栏仍保留该文件——同卷默认效果应是移动而非复制",
      })
      .toBe(0);
  } finally {
    const restoreError = restoreFixture();
    if (restoreError) {
      // 恢复失败不改变 smoke 结论，只留痕给排障。
      process.stdout.write(`[ui-e2e] WARN 夹具搬回失败：${restoreError}\n`);
    }
    // 退分屏，把单栏状态还给后续用例（遗留的第 2 栏指向已删除的目标目录，
    // 会在后续用例里垫一层 loadFailed 现场）。尽力退出，失败仅 WARN。
    try {
      await ctrlKey({
        key: "\\",
        code: "Backslash",
        windowsVirtualKeyCode: 220,
        nativeVirtualKeyCode: 220,
      });
      await expect
        .poll(
          () => page.getByRole("listbox", { name: nameOr(labels("browser.list.label")) }).count(),
          { timeout: 10000, message: "分屏未退出回单栏" },
        )
        .toBe(1);
    } catch (error) {
      process.stdout.write(
        `[ui-e2e] WARN 分屏未能退出（尽力清理）：${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    await session.detach().catch(() => {});
  }
}

/**
 * 票 #243 / #264：进场动画只播一次，滚动复用不重播。
 *
 * jsdom 测不了真滚动，所以这条只能在 harness 里验。原版直接断言「当前首屏行带
 * `row-enter`」，但它是串行链的第 4 条：前置 wheel-scroll / cdp-key-navigation
 * 已把夹具目录的行 id 记进 pane 级已见集合，且滚回顶部的行是重挂载行——`row-enter`
 * 类永远不会再出现，断言必死（#264，复现 ×3）。
 *
 * 修法：smoke 自给自足——在夹具旁造一个未访问过的兄弟目录（entry id 按
 * 「根 + 片段 + 名称 + 种类」哈希，新目录的 id 必然全新），经地址栏导航过去：
 *
 * 1. 新目录首屏行带 `row-enter` —— 进场接线成立（首访必播）；
 * 2. 滚走再滚回，同一 `data-entry-index` 的行**不许**再带 `row-enter`
 *    —— 已见集合拦住重播（#243 语义原样保留）；
 *
 * finally 尽力导航回夹具并清掉临时目录——票 #279 起这只是清理，pane-drag
 * 已自建前置导航，不再依赖本步骤的成功。
 */
const ROW_ENTER_TARGET_FILES = 300; // 足够滚出视口（滚 2000px ≈ 50+ 行），又不拖慢准备

async function smokeRowEnterNoReplay(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  // 目录名带进程级随机后缀：entry id 由「根 + 片段 + 名称 + 种类」哈希而来，
  // --repeat 第二轮重建同名目录会得到与上一轮完全相同的 id，已进 pane 级 seen
  // 集合 → 首访动画不再播（真机 r2 复现过）。后缀让每轮的 id 全新。
  const enterTarget = resolve(
    fixtureDir,
    "..",
    `ui-e2e-enter-target-${process.hrtime.bigint().toString(36)}`,
  );
  rmSync(enterTarget, { recursive: true, force: true });
  mkdirSync(enterTarget, { recursive: true });
  for (let index = 0; index < ROW_ENTER_TARGET_FILES; index += 1) {
    writeFileSync(
      join(enterTarget, `ui-e2e-enter-${String(index).padStart(3, "0")}.txt`),
      "ui-e2e\n",
      "utf8",
    );
  }

  const session = await page.context().newCDPSession(page);
  const navigateTo = (dir) => submitAddressBarPath(page, session, dir);

  const listbox = page.locator('[role="listbox"]').first();
  const firstRow = () => listbox.locator('[role="option"][data-entry-index]').first();
  const scrollTo = (top) =>
    listbox.evaluate((el, value) => {
      el.scrollTop = value;
    }, top);

  try {
    // 此前 smoke 均未分屏，第 1 栏即活动栏；显式聚焦一次，防持久化残留分屏时
    // Ctrl+L 落到别的栏。
    await listbox.focus();
    await navigateTo(enterTarget);

    await expect(listbox).toBeVisible({ timeout: 15000 });
    await expect.poll(() => firstRow().count(), { timeout: 15000 }).toBe(1);
    const firstIndex = await firstRow().getAttribute("data-entry-index");
    await expect
      .poll(() => firstRow().getAttribute("class"), {
        timeout: 15000,
        message: "新目录首屏行没有进场动画（动画未接线）",
      })
      .toContain("row-enter");

    await scrollTo(2000);
    await expect
      .poll(() => firstRow().getAttribute("data-entry-index"), {
        timeout: 10000,
        message: "滚动后首行未更新，视口没动",
      })
      .not.toBe(firstIndex);

    await scrollTo(0);
    const returned = listbox.locator(`[role="option"][data-entry-index="${firstIndex}"]`).first();
    await expect.poll(() => returned.count(), { timeout: 10000 }).toBe(1);
    await expect
      .poll(() => returned.getAttribute("class"), {
        timeout: 5000,
        message: "滚动复用行重播了进场动画",
      })
      .not.toContain("row-enter");
  } finally {
    // 回夹具（必须先于 detach：导航仍走 CDP 键盘 / insertText 链路）。
    // 票 #279 起本步骤是尽力清理，不再是 pane-drag 的前提——那个 smoke 已自己
    // 导航回夹具。失败只留 WARN，供排障区分「清理失败」与「拖拽回归」。
    try {
      await navigateTo(fixtureDir);
      const location = page.locator('[aria-current="location"]').first();
      await expect
        .poll(() => location.textContent(), {
          timeout: 15000,
          message: "row-enter smoke 未能导航回夹具目录",
        })
        .toContain(fixtureDir.split(/[\\/]/).pop());
    } catch (error) {
      process.stdout.write(
        `[ui-e2e] WARN row-enter 未能回到夹具目录（尽力清理失败，非后续 smoke 前提）：${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
    await session.detach().catch(() => {});
    rmSync(enterTarget, { recursive: true, force: true });
  }
}

/**
 * 票 #245：1000 项 + 动画全开的滚动帧率探针（ADR-0008 §9.1 / §9.4）。
 *
 * CDP 真滚轮持续滚动夹具目录，页内 rAF 采样帧间隔。预算按刷新率自适应
 * （2026-12-10 用户拍板，替代固定 16.7ms）：正式采样前先在静止画面标定
 * vsync 周期（rAF 中位间隔），预算 = 刷新周期 + 1ms——判「没掉帧」而不是
 * 「间隔 ≤ 16.7ms」。固定预算在 60Hz 面板上贴 vsync 单帧物理下限
 * （≈16.67ms），量化抖动即假红。标定不可信（周期 <2ms / >25ms 或帧数
 * 不足）按 60Hz 兜底并在 result 留痕。方向每 250ms 翻一次，保证采样窗口
 * 内始终有真实滚动工作（滚到底还往下滚不产生渲染工作，帧率会假绿）。
 */
const FPS_VSYNC_CALIBRATE_MS = 500;
const FPS_MIN_PERIOD_MS = 2; // <2ms（>500Hz）视为标定不可信
const FPS_MAX_PERIOD_MS = 25; // >25ms（<40Hz）视为标定不可信
const FPS_FALLBACK_PERIOD_MS = 1000 / 60; // 标定不可信时按 60Hz 兜底
const FPS_SAMPLE_MS = 2500;
const FPS_WHEEL_STEP = 400;
const MIN_CREDIBLE_FRAMES = 50; // 采样下限：低于此数视同未产出（探针与判读共用）

async function calibrateVsyncPeriod(page) {
  return page.evaluate(
    ({ sampleMs, minPeriodMs, maxPeriodMs, fallbackPeriodMs }) =>
      new Promise((resolve) => {
        const intervals = [];
        let last = performance.now();
        const startedAt = last;
        const tick = (now) => {
          intervals.push(now - last);
          last = now;
          if (now - startedAt >= sampleMs) {
            const sorted = intervals.slice(1).sort((a, b) => a - b);
            const median = sorted[Math.ceil(0.5 * sorted.length) - 1] ?? fallbackPeriodMs;
            const trusted = sorted.length >= 15 && median >= minPeriodMs && median <= maxPeriodMs;
            resolve({
              periodMs: trusted ? median : fallbackPeriodMs,
              trusted,
              frames: sorted.length,
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    {
      sampleMs: FPS_VSYNC_CALIBRATE_MS,
      minPeriodMs: FPS_MIN_PERIOD_MS,
      maxPeriodMs: FPS_MAX_PERIOD_MS,
      fallbackPeriodMs: FPS_FALLBACK_PERIOD_MS,
    },
  );
}

/** 三态视图切换（票 #126）：点工具栏真实按钮，不注入内部状态。 */
async function setViewMode(page, mode) {
  await page.getByRole("button", { name: nameOr(labels(`browser.view.${mode}`)) }).click();
  await expect(page.locator(`[data-view="${mode}"]`).first()).toBeVisible({ timeout: 15000 });
}

async function fpsScrollProbe(page, { selector = '[role="listbox"]' } = {}) {
  const listbox = page.locator(selector).first();
  await expect(listbox).toBeVisible({ timeout: 15000 });
  const box = await listbox.boundingBox();
  if (!box) {
    throw new Error("列表无包围盒，帧率探针无法定位滚动区");
  }
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // 预算标定：滚动开始前在静止画面量本机 vsync 周期（ADR-0008 §9.4）。
  const calibration = await calibrateVsyncPeriod(page);
  const refreshHz = Math.round(1000 / calibration.periodMs);
  const budgetMs = calibration.periodMs + 1;

  const sampling = page.evaluate(
    ({ sampleMs }) =>
      new Promise((resolve) => {
        const intervals = [];
        let last = performance.now();
        const startedAt = last;
        const tick = (now) => {
          intervals.push(now - last);
          last = now;
          if (now - startedAt >= sampleMs) {
            const sorted = [...intervals.slice(1)].sort((a, b) => a - b);
            const percentile = (ratio) => sorted[Math.ceil(ratio * sorted.length) - 1] ?? sorted[0];
            resolve({
              frames: sorted.length,
              medianMs: percentile(0.5),
              p95Ms: percentile(0.95),
              maxMs: sorted.at(-1),
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sampleMs: FPS_SAMPLE_MS },
  );

  const session = await page.context().newCDPSession(page);
  const startedAt = Date.now();
  let downward = true;
  try {
    while (Date.now() - startedAt < FPS_SAMPLE_MS) {
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: point.x,
        y: point.y,
        deltaX: 0,
        deltaY: downward ? FPS_WHEEL_STEP : -FPS_WHEEL_STEP,
      });
      downward = !downward;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    await session.detach().catch(() => {});
  }

  const stats = await sampling;
  if (!stats || stats.frames < MIN_CREDIBLE_FRAMES) {
    throw new Error(`帧率采样不足（${stats ? stats.frames : 0} 帧），数据不可信`);
  }
  return { ...stats, refreshHz, budgetMs, vsyncCalibration: calibration };
}

/**
 * 票 #339 母票验收 1：交互态帧率探针的通用核心。
 *
 * 与 fpsScrollProbe 共用 vsync 标定 + rAF 采样口径（ADR-0008 §9.4），差别只在
 * 「采样窗口内制造哪种真输入」——driver 收到 CDP session 与截止时间，在窗口内
 * 持续 dispatch 真实输入。结果结构与滚动探针一致，便于同口径比 p95 / 预算。
 * 三场景（方向键 / 拖拽 / 拖列宽）的数据合并进 fps-scroll-500 entry 的
 * interactions 字段，门禁判据不变：p95 ≤ 预算（刷新周期 + 1ms）；观测模式只写数。
 */
async function fpsInteractProbe(page, driver) {
  const calibration = await calibrateVsyncPeriod(page);
  const refreshHz = Math.round(1000 / calibration.periodMs);
  const budgetMs = calibration.periodMs + 1;

  const sampling = page.evaluate(
    ({ sampleMs }) =>
      new Promise((resolve) => {
        const intervals = [];
        let last = performance.now();
        const startedAt = last;
        const tick = (now) => {
          intervals.push(now - last);
          last = now;
          if (now - startedAt >= sampleMs) {
            const sorted = [...intervals.slice(1)].sort((a, b) => a - b);
            const percentile = (ratio) => sorted[Math.ceil(ratio * sorted.length) - 1] ?? sorted[0];
            resolve({
              frames: sorted.length,
              medianMs: percentile(0.5),
              p95Ms: percentile(0.95),
              maxMs: sorted.at(-1),
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sampleMs: FPS_SAMPLE_MS },
  );

  const session = await page.context().newCDPSession(page);
  const deadline = Date.now() + FPS_SAMPLE_MS;
  try {
    await driver({ session, deadline });
  } finally {
    await session.detach().catch(() => {});
  }

  const stats = await sampling;
  if (!stats || stats.frames < MIN_CREDIBLE_FRAMES) {
    throw new Error(`交互态帧率采样不足（${stats ? stats.frames : 0} 帧），数据不可信`);
  }
  return { ...stats, refreshHz, budgetMs, vsyncCalibration: calibration };
}

// 票 #339：三场景每个有界步进内的真输入簇大小。受 verify-harness「无 sleep 式
// 等待」守卫约束，步进只用 setTimeout(resolve, 250)；簇内是真实 CDP 输入，
// 不是等待——保证采样窗口内有足够 dispatch 压力，又不引入第二种定时器写法。
const FPS_ARROW_BURST = 16;
const FPS_DRAG_BURST = 8;

/** 方向键导航：聚焦列表后密集交替 ArrowDown/ArrowUp，制造「每键全树 diff」。 */
async function fpsArrowKeysProbe(page, sessionInfo) {
  await navigateToFixtureFirst(page, sessionInfo);
  await setViewMode(page, "list");
  const listbox = page.locator('[role="listbox"]').first();
  await listbox.focus();
  const down = {
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
  };
  const up = {
    key: "ArrowUp",
    code: "ArrowUp",
    windowsVirtualKeyCode: 38,
    nativeVirtualKeyCode: 38,
  };
  return fpsInteractProbe(page, async ({ session, deadline }) => {
    let index = 0;
    while (Date.now() < deadline) {
      for (let burst = 0; burst < FPS_ARROW_BURST && Date.now() < deadline; burst += 1) {
        const def = (index + burst) % 2 === 0 ? down : up;
        await session.send("Input.dispatchKeyEvent", { ...def, type: "keyDown" });
        await session.send("Input.dispatchKeyEvent", { ...def, type: "keyUp" });
      }
      index += FPS_ARROW_BURST;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });
}

/**
 * 跨栏拖拽：单栏起手 + 窗口内往返 pointermove（拖影逐帧跟随，
 * 即子票 a 的「pointermove 逐事件 dispatch + context 每渲染新建」热点）。
 * 往返区间严格落在列表框内，避免指针越界触发对外拖出（票 205）；
 * 结束 Escape 取消拖拽态，不落盘、零夹具副作用。
 */
async function fpsPaneDragProbe(page, sessionInfo) {
  await navigateToFixtureFirst(page, sessionInfo);
  await setViewMode(page, "list");
  const listbox = page.locator('[role="listbox"]').first();
  const row = listbox.locator('[role="option"][data-entry-index]').first();
  const rowBox = await row.boundingBox();
  const listBox = await listbox.boundingBox();
  if (!rowBox || !listBox) {
    throw new Error("拖拽帧率探针无首行/列表包围盒");
  }
  const from = { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 };
  const inset = Math.min(40, listBox.width / 4);
  const lo = { x: listBox.x + inset, y: from.y };
  const hi = { x: listBox.x + listBox.width - inset, y: from.y };
  return fpsInteractProbe(page, async ({ session, deadline }) => {
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: from.x,
      y: from.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    let index = 0;
    try {
      while (Date.now() < deadline) {
        for (let burst = 0; burst < FPS_DRAG_BURST && Date.now() < deadline; burst += 1) {
          const point = (index + burst) % 2 === 0 ? hi : lo;
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: point.x,
            y: point.y,
            buttons: 1,
          });
        }
        index += FPS_DRAG_BURST;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } finally {
      // Escape 取消拖拽态（paneDragContext window keydown）；随后松手，idle 态自挡不落盘。
      await session.send("Input.dispatchKeyEvent", {
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
        type: "keyDown",
      });
      await session.send("Input.dispatchKeyEvent", {
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
        type: "keyUp",
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: lo.x,
        y: lo.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    }
  });
}

/** 列宽拖拽：列视图 active 列的 separator 上往返 pointermove，制造逐帧 setState。 */
async function fpsColumnResizeProbe(page, sessionInfo) {
  await navigateToFixtureFirst(page, sessionInfo);
  await setViewMode(page, "columns");
  const separator = page.locator('[data-column-active="true"] [role="separator"]').first();
  const sepBox = await separator.boundingBox();
  if (!sepBox) {
    throw new Error("列宽帧率探针无拖拽柄包围盒");
  }
  const y = sepBox.y + sepBox.height / 2;
  const baseX = sepBox.x + sepBox.width / 2;
  return fpsInteractProbe(page, async ({ session, deadline }) => {
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: baseX,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    let index = 0;
    try {
      while (Date.now() < deadline) {
        for (let burst = 0; burst < FPS_DRAG_BURST && Date.now() < deadline; burst += 1) {
          const dx = (index + burst) % 2 === 0 ? 60 : -60;
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: baseX + dx,
            y,
            buttons: 1,
          });
        }
        index += FPS_DRAG_BURST;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } finally {
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: baseX,
        y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    }
  });
}

/**
 * 票 #173：页内 invoke 录包器（best-effort，带安装自检）。
 *
 * 票面口径是包一层 __TAURI_INTERNALS__.invoke；实测（2026-12-13 真机探针）当前
 * tauri 注入的 internals 上 invoke / postMessage / transformCallback / callbacks /
 * runCallback 全部 non-writable + non-configurable，注入脚本在建档期把传输引用收进
 * 闭包——普通赋值静默失败；window.ipc / window.__TAURI_INTERNALS__ / JSON.stringify /
 * chrome.webview.postMessage 各层换防都拿不到呼叫路径（探针记录见票 #173 评论）。
 * 因此这里先包装再自检：装完立即调一次 get_undo_state，若记录没进来就判定录包器
 * 不可用——红线扫描 skip（WARN 留痕），绝不让死记录假装全绿。未来 tauri 放开
 * internals 可写性时录包器自动激活。记录挂 window 而非 internals（后者可扩展性未知）。
 */
const RECORDER_PROBE_CMD = "get_undo_state";

/** 录包器是否真实生效（runChecks 的安装自检落定；用例按需追加请求侧断言）。 */
let invokeRecorderActive = false;
const recorderAvailable = () => invokeRecorderActive;

async function installInvokeRecorder(page) {
  return page.evaluate(async (probeCmd) => {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {
      return {
        installed: false,
        reason: "页面里没有 __TAURI_INTERNALS__.invoke（未以 Tauri 形态运行）",
      };
    }
    const records = [];
    const original = internals.invoke;
    internals.invoke = function recordedInvoke(cmd, payload, options) {
      let snapshot = null;
      try {
        snapshot = payload === undefined ? null : JSON.parse(JSON.stringify(payload));
      } catch {
        snapshot = { __recordError: "payload-not-json" };
      }
      records.push({ cmd, payload: snapshot, at: Date.now() });
      return original.call(internals, cmd, payload, options);
    };
    window.__buddyxInvokeRecords = records;
    try {
      await internals.invoke(probeCmd);
    } catch {
      // 探针命令失败不影响判定：看的是记录有没有进来。
    }
    const installed = records.some((record) => record.cmd === probeCmd);
    return {
      installed,
      reason: installed
        ? null
        : "internals 全 non-configurable，invoke 包装未生效（tauri 注入脚本闭包收编传输引用）",
    };
  }, RECORDER_PROBE_CMD);
}

/** 取走并清空录包器记录（每用例一冲刷：违规可归因到用例）。 */
async function drainInvokeRecords(page) {
  return page.evaluate(() => {
    const records = window.__buddyxInvokeRecords;
    if (!records) {
      return [];
    }
    const drained = records.map((record) => ({ ...record }));
    records.length = 0;
    return drained;
  });
}

/**
 * 票 #173 红线 spec ②（coding-standards §7）：invoke 载荷出现路径字符串即红。
 * 判据：盘符（X:\ / X:/，前面须是行首或非字母，避免误伤长 token 里的字母段）
 * 或 UNC（\\）。载荷里合法出现的是逻辑标识（rootId / segments 片段 / 过滤词 /
 * 条目名）；盘符与 UNC 只会来自前端拼路径。宁可误报红让人看，不可漏报。
 * 唯一豁免：resolve_navigation_target 的 input——地址栏是用户键入原文，前端
 * 原样转发给 Rust 解析（红线约束的是前端构造路径，不是转发用户输入）。
 */
const PATH_INVOKE_PATTERN = /(^|[^A-Za-z])[A-Za-z]:[\\/]|\\\\/;
const PATH_SCAN_EXEMPT_FIELDS = { resolve_navigation_target: ["input"] };

function collectPathViolations(record) {
  const violations = [];
  const exemptFields = PATH_SCAN_EXEMPT_FIELDS[record.cmd] ?? [];
  const walk = (node, path) => {
    if (typeof node === "string") {
      if (PATH_INVOKE_PATTERN.test(node)) {
        violations.push({
          cmd: record.cmd,
          payloadPath: path || "(root)",
          sample: node.slice(0, 80),
        });
      }
    } else if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        walk(value, path ? `${path}.${key}` : key);
      }
    }
  };
  const payload = record.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (!exemptFields.includes(key)) {
        walk(value, key);
      }
    }
  } else {
    walk(payload, "");
  }
  return violations;
}

function shuffleInPlace(list) {
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

/**
 * 票 #173 spec ①（票 #14 红线机器断言）：过滤输入 → 过滤在后端匹配且响应分页。
 *
 * 隔离夹具是证明本体：550 个 ASCII 名普通文件 + 5 个含「量子」的文件 + 1 个
 * 普通嵌套子文件。550 > MAX_PAGE_SIZE(500)，且任意合理排序下 ASCII 名都在 CJK
 * 之前——未过滤的首窗装不下 5 个匹配项中的任何一个。因此：
 * - DOM 恰出 5 行、逐行含匹配词 → 过滤在后端完成（前端对已取窗口本地筛
 *   必然一行都出不来）；嵌套普通文件出现即递归泄漏。
 * - 请求侧断言（payload.filter 等于输入词、page.limit 有界）仅在录包器可用时
 *   追加；录包器在当前 tauri 注入下不可用（见 installInvokeRecorder 注释），
 *   DOM 证据链独立成立。
 */
async function smokeFilterBackend(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  const caseDir = resolve(fixtureDir, "..", "ui-e2e-case-filter");
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  for (let index = 0; index < FILTER_PLAIN_FILES; index += 1) {
    writeFileSync(join(caseDir, `entry-${String(index).padStart(3, "0")}.txt`), "plain\n", "utf8");
  }
  for (let index = 0; index < FILTER_MATCH_FILES; index += 1) {
    writeFileSync(join(caseDir, `量子样本-${index}.txt`), "filter\n", "utf8");
  }
  mkdirSync(join(caseDir, "子目录"), { recursive: true });
  writeFileSync(join(caseDir, "子目录", "嵌套普通.txt"), "nested\n", "utf8");

  const session = await page.context().newCDPSession(page);
  try {
    // 前置隔离：聚焦第 1 栏再导航（同 pane-drag 口径，不依赖前一用例的清理）。
    const firstList = page.locator('[role="listbox"]').first();
    await firstList.focus();
    await submitAddressBarPath(page, session, caseDir);
    const location = page.locator('[aria-current="location"]').first();
    await expect
      .poll(() => location.textContent(), {
        timeout: 15000,
        message: "filter spec 前置导航未到隔离夹具目录",
      })
      .toContain("ui-e2e-case-filter");

    // FilterBox 锚点：role=searchbox + aria-label（browser.filter.label，双语各一）。
    const filterBox = page.getByRole("searchbox", {
      name: nameOr(labels("browser.filter.label")),
    });
    await expect(filterBox).toBeVisible({ timeout: 15000 });
    await filterBox.click();
    await session.send("Input.insertText", { text: FILTER_WORD });

    // 请求侧断言：只在录包器可用时追加（不可用时 DOM 证据链独立成立）。
    if (await recorderAvailable(page)) {
      let matchedRequest = null;
      await expect
        .poll(
          async () => {
            for (const record of await drainInvokeRecords(page)) {
              if (record.cmd === "list_directory_page" && record.payload?.filter === FILTER_WORD) {
                matchedRequest = record;
              }
            }
            return matchedRequest === null ? 0 : 1;
          },
          {
            timeout: 15000,
            message: "过滤输入后未录到带 filter 的 list_directory_page 请求（过滤没进后端）",
          },
        )
        .toBe(1);
      const limit = matchedRequest.payload?.page?.limit;
      if (typeof limit !== "number" || limit < 1 || limit > IPC_MAX_PAGE_SIZE) {
        throw new Error(
          `list_directory_page 请求 page.limit 越界（红线：响应必须分页）：${JSON.stringify(limit)}`,
        );
      }
    }

    // 响应侧（核心证据）：DOM 行数 = 文件系统真相，且逐行都是匹配项。
    const listbox = page
      .getByRole("listbox", { name: nameOr(labels("browser.list.label")) })
      .nth(0);
    await expect
      .poll(() => listbox.locator('[role="option"]').count(), {
        timeout: 15000,
        message:
          "过滤后 DOM 行数不等于匹配文件数——0 行 = 过滤在前端做（首窗里没有匹配项可筛），N 行 = 结果混入非匹配项",
      })
      .toBe(FILTER_MATCH_FILES);
    const rows = listbox.locator('[role="option"]');
    const rowCount = await rows.count();
    for (let index = 0; index < rowCount; index += 1) {
      const text = (await rows.nth(index).textContent())?.trim() ?? "";
      if (!text.includes(FILTER_WORD)) {
        throw new Error(
          `第 ${index} 行「${text}」不含过滤词——结果混入非匹配项（递归泄漏或前端过滤）`,
        );
      }
    }
  } finally {
    // 清过滤（Ctrl+A + Delete，避免残留词污染后续用例的夹具列表）→ 回夹具
    //（尽力清理，同 row-enter 口径）→ 删隔离目录。
    try {
      const filterBox = page.getByRole("searchbox", {
        name: nameOr(labels("browser.filter.label")),
      });
      await filterBox.click();
      const key = async (keyDef, modifiers = 0) => {
        await session.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers, ...keyDef });
        await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...keyDef });
      };
      await key({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 }, 2);
      await key({
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
        nativeVirtualKeyCode: 46,
      });
      await expect
        .poll(() => filterBox.inputValue(), { timeout: 10000, message: "过滤词未清空" })
        .toBe("");
      // 焦点还回列表：FilterBox 的按键 stopPropagation（票 #144 起），焦点留在
      // 过滤框里发 Ctrl+L 会被吃掉，地址框永远出不来（真机复现过）。
      await page
        .locator('[role="listbox"]')
        .first()
        .focus()
        .catch(() => {});
      await submitAddressBarPath(page, session, fixtureDir);
      const location = page.locator('[aria-current="location"]').first();
      await expect
        .poll(() => location.textContent(), { timeout: 15000 })
        .toContain(fixtureDir.split(/[\\/]/).pop());
    } catch (error) {
      process.stdout.write(
        `[ui-e2e] WARN filter 未能回到夹具目录（尽力清理失败）：${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
    await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

/**
 * 票 #173 spec ③：10 万项夹具下 DOM role=option 数有界（分页窗口红线，@local）。
 *
 * BUDDYX_PERF_LARGE_DIR 由 owner 手动供给（perf:check:large 与 new-fixture large
 * 生成档已退役，票 #363 / ADR-0008 §9.5；规模探针用 `new-fixture.ps1 -Profile
 * custom -Count 100000` 现做现删）。环境未配置时用例 skip——CI 没有 10 万项
 * 夹具，本地配了才跑。断言：导航到大目录后 role=option 总数不超过 MAX_PAGE_SIZE
 * ——「前端只持可见窗口」的可观察判据（ADR-0005；typical 夹具同断言由
 * typical-500-rows 隐含覆盖，在 CI 可跑）。
 */
async function smokeLargeDirOptionsBounded(page, sessionInfo) {
  const largeDir = process.env.BUDDYX_PERF_LARGE_DIR;
  if (!largeDir || !existsSync(largeDir)) {
    throw new SkipCheck(
      "未配置 BUDDYX_PERF_LARGE_DIR（10 万项夹具，@local：CI 自动跳过，本地配置后运行）",
    );
  }
  const fixtureDir = resolve(sessionInfo.fixture);
  const session = await page.context().newCDPSession(page);
  try {
    const firstList = page.locator('[role="listbox"]').first();
    await firstList.focus();
    await submitAddressBarPath(page, session, largeDir);
    const location = page.locator('[aria-current="location"]').first();
    await expect
      .poll(() => location.textContent(), {
        timeout: 20000,
        message: "未导航到 10 万项大目录",
      })
      .toContain(largeDir.split(/[\\/]/).pop());
    const listbox = page
      .getByRole("listbox", { name: nameOr(labels("browser.list.label")) })
      .nth(0);
    await expect
      .poll(() => listbox.locator('[role="option"][data-entry-index]').count(), {
        timeout: 20000,
        message: "大目录未渲染出行",
      })
      .toBeGreaterThan(0);
    const optionCount = await listbox.locator('[role="option"]').count();
    if (optionCount > IPC_MAX_PAGE_SIZE) {
      throw new Error(
        `大目录 DOM 行数 ${optionCount} 超过分页窗口 ${IPC_MAX_PAGE_SIZE}（红线：前端只持可见窗口）`,
      );
    }
  } finally {
    try {
      await submitAddressBarPath(page, session, fixtureDir);
      const location = page.locator('[aria-current="location"]').first();
      await expect
        .poll(() => location.textContent(), { timeout: 15000 })
        .toContain(fixtureDir.split(/[\\/]/).pop());
    } catch (error) {
      process.stdout.write(
        `[ui-e2e] WARN 大目录用例未能回到夹具目录：${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
    await session.detach().catch(() => {});
  }
}

// ---- 票 #175：P0 场景扩面共用助手 ----
// CDP 合成键独立版（submitAddressBarPath 内的 key 是闭包私有）；修饰键 2 = Ctrl。
const KEY_ENTER = {
  key: "Enter",
  code: "Enter",
  windowsVirtualKeyCode: 13,
  nativeVirtualKeyCode: 13,
};
const KEY_ESC = {
  key: "Escape",
  code: "Escape",
  windowsVirtualKeyCode: 27,
  nativeVirtualKeyCode: 27,
};
const KEY_F2 = { key: "F2", code: "F2", windowsVirtualKeyCode: 113, nativeVirtualKeyCode: 113 };
const KEY_DELETE = {
  key: "Delete",
  code: "Delete",
  windowsVirtualKeyCode: 46,
  nativeVirtualKeyCode: 46,
};
const KEY_HOME = { key: "Home", code: "Home", windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 };
const KEY_SPACE = { key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
const KEY_CTRL_L = { key: "l", code: "KeyL", windowsVirtualKeyCode: 76, nativeVirtualKeyCode: 76 };
const KEY_CTRL_Z = { key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90 };

async function dispatchKey(session, keyDef, modifiers = 0) {
  await session.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers, ...keyDef });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...keyDef });
}

// 合成键偶发丢失（票 #361：第二轮 CI 两种 job 各实锤一次 Ctrl+Space 不翻转，
// 同代码重试轮即绿）：「发键 → 观察翻转 → 有界重发」收敛进 dispatchKeyUntil，
// M4 扩面的键驱动用例（Quick Look 的 Space/Esc/←→、强确认 Shift+Del、F5 等）
// 一律走这里，不再赌单发。
//
// - verify：「键已生效」的断言。每轮预算不同——中间轮 settle 快速判断（丢了
//   立刻补发），末轮 final 放宽，让真实失败现场浮出来而不是被重发掩盖。
// - resendWhen：「键还没被吃掉」的可观察状态。只有它成立才重发；键其实已生效、
//   只是观察慢时只延长观察不二次派发——Enter 重发会把改名输入框外的列表项
//   打开，Ctrl+Z / Delete 重发会伤及无关条目，这类键必须防。缺省（null）视为可重发，
//   仅用于重发自身幂等的键（F2 / Esc）。
// - refocus：每轮重发前恢复焦点与前置态（键丢失常伴随焦点漂移，如重定标 Home）。
async function dispatchKeyUntil(
  session,
  keyDef,
  {
    modifiers = 0,
    attempts = 3,
    settleTimeout = 2000,
    finalTimeout = 5000,
    verify,
    resendWhen = null,
    refocus = null,
  },
) {
  for (let round = 1; round <= attempts; round += 1) {
    try {
      await verify(round === attempts ? finalTimeout : settleTimeout);
      return;
    } catch (error) {
      if (round === attempts) throw error;
    }
    if (resendWhen === null || (await resendWhen())) {
      if (refocus) await refocus();
      await dispatchKey(session, keyDef, modifiers);
    }
  }
}

// 单选首行：Home 把键盘光标收到 0（幂等），行未被选中时 Ctrl+Space 补选（切换语义，
// 先读 aria-selected 防止把已选中行切掉）。F2 / Delete 都要求恰好单选。
//
// 第二轮 CI 在两种 job 各实锤一次「行在场、Ctrl+Space 后 aria-selected 不翻转」
// （同代码重试轮即绿）——合成键偶发丢失，不赌单发：每轮 Home 重定标 + Ctrl+Space
// 走 dispatchKeyUntil 有界重发（票 #361 收敛后的公共原语）。
async function selectSingleRowZero(page, session) {
  const listbox = page.locator('[role="listbox"]').first();
  const row = listbox.locator('[data-entry-index="0"]');
  await expect(row).toHaveCount(1, { timeout: 15000, message: "列表没有可操作的首行" });
  await listbox.focus();
  await dispatchKey(session, KEY_HOME);
  if ((await row.getAttribute("aria-selected")) === "true") {
    return;
  }
  await dispatchKeyUntil(session, KEY_SPACE, {
    modifiers: 2,
    verify: (timeout) => expect(row).toHaveAttribute("aria-selected", "true", { timeout }),
    // 切换语义：只在前次派发未生效（仍未选中）时重发，防止把已选中行切掉。
    resendWhen: async () => (await row.getAttribute("aria-selected")) !== "true",
    refocus: async () => {
      await listbox.focus();
      await dispatchKey(session, KEY_HOME);
    },
  });
}

// 地址栏原生提交（不经 submitAddressBarPath 的面包屑成功轮询）：错误态用例要走
// 「提交失败」路径，导航不发生时面包屑不会动，只能断言 alert 本身。
async function submitAddressRaw(page, session, dir) {
  const listbox = page.locator('[role="listbox"]').first();
  await listbox.focus().catch(() => {}); // 错误态可能无列表（导航失败 / loadFailed）；Ctrl+L 窗口级可达
  await dispatchKey(session, KEY_CTRL_L, 2);
  const addressInput = page.getByRole("textbox", {
    name: nameOr(labels("browser.address.edit")),
  });
  await expect(addressInput).toBeVisible({ timeout: 15000 });
  await session.send("Input.insertText", { text: dir });
  await dispatchKey(session, KEY_ENTER);
}

// icacls 包装：拒读设置失败立刻红（夹具不完整比静默漏测更诚实）。
function icacls(target, args) {
  const run = spawnSync("icacls.exe", [target, ...args], { encoding: "utf8" });
  if (run.error || run.status !== 0) {
    throw new Error(
      `icacls ${args.join(" ")} 失败：${run.stderr || run.error || "exit " + run.status}`,
    );
  }
}

// WCAG 相对亮度对比度（软渲染稳定：只用 computed style，不碰 GPU 像素）。
function contrastRatio(fg, bg) {
  const parse = (value) => {
    const match = value.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const linear = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (rgb) =>
    rgb ? 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]) : null;
  const fgLum = luminance(parse(fg));
  const bgLum = luminance(parse(bg));
  if (fgLum === null || bgLum === null) return null;
  return (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
}

// 读取回收站 $I 元数据（布局与 src-tauri/src/fs/trash.rs 一致）：
// u64 版本 | u64 原始大小 | u64 删除时间(FILETIME) | u32 路径长度(UTF-16) | UTF-16 路径。
// 按原路径 + 删除时间下限找对应记录；读不到的 SID 子目录（别的用户）跳过，
// 与 Rust 侧 build_volume 同口径。找不到返回 null。
function findTrashedRecord(originalPath, deletedAfterUnixSec) {
  const binRoot = join(originalPath.slice(0, 3), "$Recycle.Bin");
  let sids = [];
  try {
    sids = readdirSync(binRoot);
  } catch {
    return null;
  }
  for (const sid of sids) {
    const dir = join(binRoot, sid);
    let items = [];
    try {
      items = readdirSync(dir);
    } catch {
      continue; // 别的用户 / 系统保护的 SID，静默跳过
    }
    for (const name of items) {
      const rest = name.startsWith("$I") ? name.slice(2) : null;
      if (rest === null) continue;
      const infoPath = join(dir, name);
      try {
        const bytes = readFileSync(infoPath);
        if (bytes.length < 28) continue;
        const version = bytes.readBigUInt64LE(0);
        if (version !== 1n && version !== 2n) continue;
        const fileTime = bytes.readBigUInt64LE(16);
        const deletedUnix = Number((fileTime - 116444736000000000n) / 10000000n);
        if (deletedUnix < deletedAfterUnixSec) continue;
        const units = bytes.readUInt32LE(24);
        const original = bytes
          .subarray(28, 28 + units * 2)
          .toString("utf16le")
          .replace(/\0+$/, "");
        if (original.toLowerCase() === originalPath.toLowerCase()) {
          return { infoPath, dataPath: join(dir, `$R${rest}`) };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

// 票 #175 spec：重命名 + 撤销（ADR-0003：rename undo = 反向改名）。
// UI 操作（F2 行内改名）→ Node 侧以文件系统为真相核对；撤销后原名字回来。
async function smokeRenameUndo(page, sessionInfo) {
  const caseDir = resolve(sessionInfo.fixture, "..", "ui-e2e-case-rename");
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  const original = join(caseDir, "rename-原名.txt");
  const renamed = join(caseDir, "rename-改名后.txt");
  writeFileSync(original, "rename\n", "utf8");
  let session = null;
  try {
    session = await page.context().newCDPSession(page);
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {}); // 前序用例可能把应用留在无列表态（shuffle 乱序）；Ctrl+L 窗口级可达
    await submitAddressBarPath(page, session, caseDir);
    await selectSingleRowZero(page, session);

    // F2 → 行内改名输入框（autofocus + 全选），输入新名回车提交
    const renameInput = page.locator('[data-entry-index] [data-column="name"] input');
    await dispatchKeyUntil(session, KEY_F2, {
      verify: (timeout) => expect(renameInput).toBeVisible({ timeout }),
      finalTimeout: 10000,
    });
    await session.send("Input.insertText", { text: "rename-改名后.txt" });
    await dispatchKeyUntil(session, KEY_ENTER, {
      settleTimeout: 2000,
      finalTimeout: 15000,
      verify: async (timeout) => {
        // Node 侧核 fs：改名落盘（列表刷新另有换代机制，这里以文件系统为真相）
        await expect
          .poll(() => existsSync(original), { timeout, message: "改名后旧名仍在磁盘上" })
          .toBe(false);
        await expect
          .poll(() => existsSync(renamed), { timeout, message: "新名未落到磁盘" })
          .toBe(true);
      },
      // 输入框还在 = Enter 确实没被吃掉，可重发；已退出编辑态则只延长观察——
      // 重发会把改名输入框外的列表项打开（票 #361 防误发）。
      resendWhen: () => renameInput.isVisible(),
    });

    // Ctrl+Z（焦点夺回列表，防输入框残留吞键）：ADR-0003 反向改名
    await page.locator('[role="listbox"]').first().focus();
    await dispatchKeyUntil(session, KEY_CTRL_Z, {
      modifiers: 2,
      settleTimeout: 2000,
      finalTimeout: 15000,
      verify: async (timeout) => {
        await expect
          .poll(() => existsSync(renamed), { timeout, message: "撤销后新名仍在磁盘上" })
          .toBe(false);
        await expect
          .poll(() => existsSync(original), { timeout, message: "撤销后原名未还原" })
          .toBe(true);
      },
      // 新名还在磁盘 = 撤销尚未发生，可重发；还原一旦落盘绝不再发——
      // 重发会撤销到本用例无关的更早步骤（票 #361 防误发）。
      resendWhen: async () => existsSync(renamed),
    });
  } finally {
    await navigateToFixtureFirst(page, sessionInfo).catch(() => {});
    if (session) await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

// 票 #175 spec：真回收站删除 + 撤销（ADR-0003：固定盘删除走回收站、登记撤销步；
// 永久删除不入栈——「撤销能还原」即回收站语义在 UI 层的可观察证明）。
// harness 单实例串行执行，满足真回收站用例的串行纪律（ci-gates §7 同源）。
//
// 首跑 CI 实证后的两处加固：
// 1. 目录放两个文件、只删一个——删空会把 listbox 整体卸载（空态面板取代列表），
//    撤销键打不进 undoLast 且后续用例的恢复导航连锁超时；双文件让焦点链路与
//    rename 用例同构（列表常驻 + 行聚焦）。
// 2. Ctrl+Z 前先读回收站 $I 元数据核验文件真进了回收站：本机回收站被禁用时
//    Shell 的 FOF_ALLOWUNDO 也落成永久删除——ADR-0003 明说永久删除不入撤销栈，
//    该环境撤销断言不成立，如实 skip（中性），不拿环境限制冒充产品红。
async function smokeDeleteRecycleUndo(page, sessionInfo) {
  const caseDir = resolve(sessionInfo.fixture, "..", "ui-e2e-case-delete");
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  const aaaPath = join(caseDir, "aaa-删除样本.txt");
  const zzzPath = join(caseDir, "zzz-留存.txt");
  writeFileSync(aaaPath, "recycle\n", "utf8");
  writeFileSync(zzzPath, "keep\n", "utf8");
  // 排序方向不定（默认名称升序，但偏好可变）：删的是「行 0」这一项，行文本说了算。
  const deletedAtMs = Date.now();
  let session = null;
  try {
    session = await page.context().newCDPSession(page);
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {}); // 前序用例可能把应用留在无列表态（shuffle 乱序）；Ctrl+L 窗口级可达
    await submitAddressBarPath(page, session, caseDir);
    await selectSingleRowZero(page, session);
    const rowText =
      (await page
        .locator('[role="listbox"]')
        .first()
        .locator('[data-entry-index="0"]')
        .textContent()) ?? "";
    const target = rowText.includes("aaa-删除样本") ? aaaPath : zzzPath;
    const keeper = target === aaaPath ? zzzPath : aaaPath;

    // Delete：固定盘无确认对话框直接送回收站（IFileOperation + FOF_ALLOWUNDO）
    await dispatchKeyUntil(session, KEY_DELETE, {
      settleTimeout: 2000,
      finalTimeout: 15000,
      verify: (timeout) =>
        expect
          .poll(() => existsSync(target), { timeout, message: "Delete 后文件仍在原目录" })
          .toBe(false),
      // 目标还在原目录 = 键未生效可重发；已消失则只延长观察——此时列表少了一行，
      // 重发 Delete 会伤及下一行（票 #361 防误发）。
      resendWhen: async () => existsSync(target),
    });
    await expect
      .poll(() => existsSync(keeper), { timeout: 10000, message: "留存文件不应被波及" })
      .toBe(true);

    // 回收站事实核验（$I 与 Rust trash.rs 同布局）：10s 内出现对应记录才继续
    try {
      await expect
        .poll(() => findTrashedRecord(target, Math.floor(deletedAtMs / 1000) - 60), {
          timeout: 10000,
          message: "删除后回收站未见对应 $I 记录",
        })
        .not.toBeNull();
    } catch {
      throw new SkipCheck(
        "删除后回收站未见对应 $I 记录（本机回收站可能未启用，Delete 落成永久删除；" +
          "ADR-0003：永久删除不入撤销栈，该环境无法验证回收站还原，如实 skip）",
      );
    }

    // Ctrl+Z：从回收站还原到原路径（走 IFileOperation，轮询放宽到 30s）。
    // 目录仍有留存文件，listbox 常驻，焦点链路与 rename 用例同构。
    await page.locator('[role="listbox"]').first().focus();
    await dispatchKeyUntil(session, KEY_CTRL_Z, {
      modifiers: 2,
      settleTimeout: 2000,
      finalTimeout: 30000,
      verify: (timeout) =>
        expect
          .poll(() => existsSync(target), {
            timeout,
            message: "撤销后文件未从回收站还原回原路径",
          })
          .toBe(true),
      // 未还原回原路径才可重发；还原落盘后绝不再发（防撤销到无关步骤，
      // 票 #361 防误发）。
      resendWhen: async () => !existsSync(target),
    });
  } finally {
    await navigateToFixtureFirst(page, sessionInfo).catch(() => {});
    if (session) await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

// 票 #175 spec：真实 watch——Node fs 建/删文件，行自动出现/消失。
// 全程不发 Ctrl+R：出现与消失只能来自后端监听（红线「监听只声明 DirTarget」，
// 前端不自扫；若 watch 断了本用例必红）。
// 首跑 CI 实证后的加固：在隔离小目录（2 个锚点文件）里做，而不是夹具根——
// 虚拟列表只渲染可见窗口，500 项夹具里新文件的行按排序落在窗口外，根本
// 不进 DOM；隔离目录行数少，锚点行与新行必在窗口内。
async function smokeWatchRealtime(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  const caseDir = resolve(fixtureDir, "..", "ui-e2e-case-watch");
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(join(caseDir, "锚点-a.txt"), "a\n", "utf8");
  writeFileSync(join(caseDir, "锚点-b.txt"), "b\n", "utf8");
  const session = await page.context().newCDPSession(page);
  try {
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {}); // 前序用例可能把应用留在无列表态（shuffle 乱序）；Ctrl+L 窗口级可达
    await submitAddressBarPath(page, session, caseDir);
    const location = page.locator('[aria-current="location"]').first();
    await expect
      .poll(() => location.textContent(), {
        timeout: 15000,
        message: "watch 用例前置导航未到隔离目录",
      })
      .toContain("ui-e2e-case-watch");
    const listbox = page
      .getByRole("listbox", { name: nameOr(labels("browser.list.label")) })
      .nth(0);
    await expect
      .poll(() => listbox.locator('[role="option"]').count(), {
        timeout: 15000,
        message: "隔离目录锚点行未就绪",
      })
      .toBe(2);

    const nonce = process.hrtime.bigint().toString(36);
    const watchName = `watch-出现-${nonce}.txt`;
    const watchPath = join(caseDir, watchName);
    const watchRow = listbox.locator('[role="option"]', { hasText: watchName });
    try {
      writeFileSync(watchPath, "watch\n", "utf8");
      await expect
        .poll(() => watchRow.count(), { timeout: 15000, message: "fs 建文件后 watch 行未自动出现" })
        .toBeGreaterThan(0);
      rmSync(watchPath, { force: true });
      await expect
        .poll(() => watchRow.count(), { timeout: 15000, message: "fs 删文件后 watch 行未自动消失" })
        .toBe(0);
    } finally {
      rmSync(watchPath, { force: true });
    }
  } finally {
    await navigateToFixtureFirst(page, sessionInfo).catch(() => {});
    await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

// 票 #175 spec：错误态——不存在的目录（地址栏行内 alert、不发生导航）与
// 权限拒绝目录（icacls RD deny → 整页 loadFailed + 顶部 ErrorBanner）。
async function smokeErrorStates(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  const deniedDir = resolve(fixtureDir, "..", "ui-e2e-case-denied");
  rmSync(deniedDir, { recursive: true, force: true });
  mkdirSync(deniedDir, { recursive: true });
  writeFileSync(join(deniedDir, "机密.txt"), "denied\n", "utf8");
  let aclSet = false;
  let session = null;
  // 票 #175：面包屑当前段的 aria-current 与侧栏当前根按钮同名。地址栏进入编辑态后
  // 面包屑 <nav> 整体卸载（AddressBar.tsx:107 提前 return），全局 .first() 会命中
  // 侧栏「本地磁盘 (C:)」根按钮（Sidebar.tsx:81）。定位器必须限定在地址栏自己的
  // <nav> 内——其 aria-label 是 browser.address.label，与侧栏的 browser.sidebar.label 不同。
  const addressNav = page.getByRole("navigation", {
    name: nameOr(labels("browser.address.label")),
  });
  const location = addressNav.locator('[aria-current="location"]');
  try {
    session = await page.context().newCDPSession(page);

    // 前置导航（#279 口径）：「面包屑不动」的断言需要一个明确起点——上轮 CI 实证
    // 应用可能停在别的目录（本地磁盘 (C:)），没有显式起点面包屑断言就是空中楼阁。
    await navigateToFixtureFirst(page, sessionInfo);

    // (a) 不存在目录：地址错误以行内 alert 呈现，停留在编辑态、不发生导航
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {});
    await submitAddressRaw(
      page,
      session,
      join(fixtureDir, "..", `buddyx-ui-e2e-不存在-${process.hrtime.bigint().toString(36)}`),
    );
    const addressError = page.locator('[role="alert"]', {
      hasText: escapeRegex(labels("ipc.error.addressNotDirectory")[0]),
    });
    await expect(addressError).toBeVisible({ timeout: 10000 });
    // 编辑态下面包屑整体不渲染，导航未发生的证据改看列表仍在夹具目录（列表可见）。
    await expect(page.locator('[role="listbox"]').first()).toBeVisible({ timeout: 5000 });
    // 必须先退出编辑态，面包屑 <nav> 才会重新挂载——否则上面的限定定位器在编辑态下
    // 无匹配元素，textContent() 会空等到超时。原代码把 Esc 放在断言之后，顺序颠倒。
    await dispatchKeyUntil(session, KEY_ESC, {
      verify: (timeout) =>
        expect(location).toBeVisible({ timeout, message: "退出编辑态后面包屑未恢复" }),
    });
    await expect
      .poll(() => location.textContent(), { timeout: 5000, message: "错误提交后面包屑不应变化" })
      .toContain("typical-500");

    // (b) 权限拒绝目录：导航可进（路径是真实目录），枚举失败 → loadFailed + ErrorBanner
    icacls(deniedDir, ["/deny", "*S-1-1-0:(OI)(CI)(RD)"]);
    aclSet = true;
    await page
      .locator('[role="listbox"]')
      .first()
      .focus()
      .catch(() => {});
    await submitAddressRaw(page, session, deniedDir);
    await expect(page.locator('[data-status="loadFailed"]')).toBeVisible({ timeout: 20000 });
    await expect(page.locator('[role="alert"]').first()).toBeVisible({ timeout: 10000 });
  } finally {
    await navigateToFixtureFirst(page, sessionInfo).catch(() => {});
    if (session) await session.detach().catch(() => {});
    if (aclSet) {
      // best-effort 恢复：复位失败不影响判读，但目录可能删不掉——下轮 rmSync force 兜底
      spawnSync("icacls.exe", [deniedDir, "/reset", "/t", "/c"], { encoding: "utf8" });
    }
    rmSync(deniedDir, { recursive: true, force: true });
  }
}

// 票 #175 spec：i18n 切换即时渲染——顶栏原生 select 切语言，t() 文本与 aria-label
// 立即翻转、<html lang> 同步；跑完恢复原语言（偏好会持久化，不恢复会污染后续用例）。
async function smokeI18nSwitch(page, sessionInfo) {
  await navigateToFixtureFirst(page, sessionInfo);
  const listbox = page.locator('[role="listbox"]').first();
  const langBefore = await page.evaluate(() => document.documentElement.lang || "zh-CN");
  const other = langBefore.includes("en") ? "zh-CN" : "en-US";
  // I18N_BUNDLES 固定序 [zh-CN, en-US]
  const expectedLabel = (locale) => {
    const bundle = I18N_BUNDLES[locale === "zh-CN" ? 0 : 1];
    return bundle.browser.list.label;
  };
  const switcher = page.getByRole("combobox", { name: nameOr(labels("language.label")) });
  await expect(switcher).toBeVisible({ timeout: 15000 });
  try {
    await switcher.selectOption(other);
    await expect
      .poll(() => listbox.getAttribute("aria-label"), {
        timeout: 10000,
        message: "切语言后列表 aria-label 未即时翻转",
      })
      .toBe(expectedLabel(other));
    await expect
      .poll(() => page.evaluate(() => document.documentElement.lang), {
        timeout: 10000,
        message: "切语言后 <html lang> 未同步",
      })
      .toBe(other);
  } finally {
    // 恢复原语言：切换写 settings.json，不恢复会把整个套件推向另一语言
    await switcher.selectOption(langBefore);
    await expect
      .poll(() => listbox.getAttribute("aria-label"), { timeout: 10000 })
      .toBe(expectedLabel(langBefore));
  }
}

// 票 #175 spec：布局与对比度（软渲染稳定：只用 boundingBox + computed style，
// 不做像素 diff）。守 #93 表头-行同 gridTracks 对齐基线与 ADR-0009 行高/文本令牌。
async function smokeLayoutMetrics(page, sessionInfo) {
  await navigateToFixtureFirst(page, sessionInfo);
  await page.mouse.move(0, 0); // 防 hover 背景污染对比度读数
  const metrics = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[role="option"][data-entry-index]')].slice(0, 5);
    const heights = rows.map((row) => row.getBoundingClientRect().height);
    const header = document.querySelector('[data-list-header="true"]');
    const firstRow = document.querySelector('[role="option"][data-entry-index="0"]');
    const columnX = (container, column) => {
      const cell = container && container.querySelector(`[data-column="${column}"]`);
      return cell ? cell.getBoundingClientRect().x : null;
    };
    const columns = {};
    for (const column of ["name", "modified", "size"]) {
      columns[column] = { header: columnX(header, column), row: columnX(firstRow, column) };
    }
    // 有效背景：沿祖先找第一个非透明背景（行与面板常为透明）
    let node = firstRow;
    let background = "rgba(0, 0, 0, 0)";
    while (node && node !== document.documentElement) {
      const computed = getComputedStyle(node).backgroundColor;
      if (computed && !computed.startsWith("rgba(0, 0, 0, 0)")) {
        background = computed;
        break;
      }
      node = node.parentElement;
    }
    const nameCell = firstRow && firstRow.querySelector('[data-column="name"]');
    return {
      heights,
      columns,
      foreground: nameCell ? getComputedStyle(nameCell).color : null,
      background,
    };
  });

  // 行高一致（--row-height 令牌：comfortable 38 / compact 36 / spacious 40，容差 1px；
  // 区间取 [30, 50] 防未来密度档微调误红）
  if (metrics.heights.length === 0) {
    throw new Error("列表没有可测量的行");
  }
  const minHeight = Math.min(...metrics.heights);
  const maxHeight = Math.max(...metrics.heights);
  if (maxHeight - minHeight > 1 || minHeight < 30 || maxHeight > 50) {
    throw new Error(`行高不一致或越界：[${metrics.heights.join(", ")}]（令牌区间 36-40）`);
  }
  // 列 x 对齐（表头与行共用 gridTracks，#93 基线）
  for (const [column, pair] of Object.entries(metrics.columns)) {
    if (pair.header === null || pair.row === null) {
      throw new Error(`列 ${column} 缺表头或行单元格，无法对齐测量`);
    }
    if (Math.abs(pair.header - pair.row) > 1) {
      throw new Error(`列 ${column} 表头与行 x 错位：header=${pair.header} row=${pair.row}`);
    }
  }
  // 文本对比度 ≥ 4.5:1（WCAG AA 正文）；背景全透明说明读数链路坏了，也判红
  const ratio = contrastRatio(metrics.foreground, metrics.background);
  if (ratio === null) {
    throw new Error(
      `对比度读数失败：foreground=${metrics.foreground} background=${metrics.background}`,
    );
  }
  if (ratio < 4.5) {
    throw new Error(
      `行名文本对比度不足：${ratio.toFixed(2)}:1（fg=${metrics.foreground} bg=${metrics.background}）`,
    );
  }
}

/**
 * 票 #126：列视图真机 smoke。
 *
 * 覆盖：三态切换 → 单击文件夹逐级展开 → 展开源/活动列两态高亮 →
 * ←/→ 切列、Enter 展开、Backspace 退列 → 窄列（默认 300px）表头/行对齐。
 * 夹具自造并在 finally 清理；退出时切回列表并回典型夹具，不污染后续用例。
 */
async function smokeColumnsView(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  const caseDir = resolve(fixtureDir, "..", "ui-e2e-case-columns");
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(join(caseDir, "level1", "level2"), { recursive: true });
  writeFileSync(join(caseDir, "note.txt"), "note\n", "utf8");
  for (let index = 0; index < 60; index += 1) {
    writeFileSync(
      join(caseDir, "level1", `level1-${String(index).padStart(2, "0")}.txt`),
      "x\n",
      "utf8",
    );
  }
  writeFileSync(join(caseDir, "level1", "level2", "deep.txt"), "deep\n", "utf8");

  const session = await page.context().newCDPSession(page);
  const key = async (key, code, vk) => {
    const def = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...def });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...def });
  };
  const columnCount = () => page.locator("[data-column-index]").count();
  const rowIndexByName = (name) =>
    page.evaluate((rowName) => {
      const column = document.querySelector('[data-column-active="true"]');
      const row = [...(column?.querySelectorAll('[role="option"]') ?? [])].find(
        (candidate) =>
          candidate.querySelector('[data-column="name"]')?.textContent?.trim() === rowName,
      );
      return row?.getAttribute("data-entry-index") ?? null;
    }, name);
  const clickRow = async (name) => {
    await expect.poll(() => rowIndexByName(name), { timeout: 15000 }).not.toBeNull();
    const index = await rowIndexByName(name);
    if (index === null) {
      throw new Error(`活动列找不到行 ${name}`);
    }
    await page.locator(`[data-column-active="true"] [data-entry-index="${index}"]`).click();
  };
  // 展开源可能落在非活动列：跨所有列按名称找那一行，读它的两态高亮。
  const rowFlags = (name) =>
    page.evaluate((rowName) => {
      for (const column of document.querySelectorAll("[data-column-index]")) {
        const row = [...column.querySelectorAll('[role="option"]')].find(
          (candidate) =>
            candidate.querySelector('[data-column="name"]')?.textContent?.trim() === rowName,
        );
        if (row) {
          return {
            expand: row.dataset.expandSource === "true",
            selected: row.getAttribute("aria-selected") === "true",
          };
        }
      }
      return null;
    }, name);

  try {
    await navigateToFixtureFirst(page, sessionInfo);
    await submitAddressBarPath(page, session, caseDir);
    await expect
      .poll(() => page.locator('[aria-current="location"]').first().textContent(), {
        timeout: 15000,
      })
      .toContain("ui-e2e-case-columns");

    await page.getByRole("button", { name: nameOr(labels("browser.view.columns")) }).click();
    await expect(page.locator('[data-view="columns"]').first()).toBeVisible({
      timeout: 15000,
    });
    await expect.poll(columnCount, { timeout: 15000 }).toBe(1);

    // 单击文件夹 → 右列展开；父列只留低强度展开源，不强选中。
    await clickRow("level1");
    await expect.poll(columnCount, { timeout: 15000 }).toBe(2);
    await expect(page.locator('[data-column-active="true"]')).toContainText("level1");
    await expect.poll(() => rowIndexByName("level1-00.txt"), { timeout: 15000 }).not.toBeNull();
    const parentFlags = await rowFlags("level1");
    if (!parentFlags?.expand || parentFlags.selected) {
      throw new Error(`展开源两态错误：${JSON.stringify(parentFlags)}`);
    }

    // 窄列（默认 300px）栅格：#103 协议，先断言滚动条占位与溢出，再逐列比边界。
    const metrics = await page.evaluate(() => {
      const column = document.querySelector('[data-column-active="true"]');
      const section = column?.querySelector('section[data-view="columns"]');
      const listbox = column?.querySelector('[role="listbox"]');
      const header = section?.querySelector("[data-list-header]");
      const row = section?.querySelector('[data-entry-index="0"]');
      const cells = (root) =>
        root
          ? [...root.querySelectorAll("[data-column]")]
              .filter((node) => node.getClientRects().length > 0)
              .map((node) => {
                const rect = node.getBoundingClientRect();
                return { column: node.dataset.column, left: rect.left, right: rect.right };
              })
          : [];
      return {
        width: column?.getBoundingClientRect().width ?? null,
        gutter: listbox ? listbox.offsetWidth - listbox.clientWidth : null,
        overflowY: listbox ? listbox.scrollHeight > listbox.clientHeight : null,
        header: cells(header),
        row: cells(row),
      };
    });
    if (metrics.width === null || metrics.width >= 360) {
      throw new Error(`列宽未落在 name-only 档（<360px）：${metrics.width}`);
    }
    if (!(metrics.gutter > 0)) {
      throw new Error(`列内滚动条未占位：gutter=${metrics.gutter}`);
    }
    if (!metrics.overflowY) {
      throw new Error("level1（60 项）在窄列下未垂直溢出，测量无效");
    }
    if (
      metrics.header.map((cell) => cell.column).join(",") !==
      metrics.row.map((cell) => cell.column).join(",")
    ) {
      throw new Error("列视图表头与首行可见列不一致");
    }
    for (const head of metrics.header) {
      const rowCell = metrics.row.find((cell) => cell.column === head.column);
      if (!rowCell) {
        throw new Error(`列 ${head.column} 缺首行单元格`);
      }
      const headerEdge = head.column === "size" ? head.right : head.left;
      const rowEdge = rowCell.column === "size" ? rowCell.right : rowCell.left;
      if (Math.abs(headerEdge - rowEdge) > 0.5) {
        throw new Error(`列 ${head.column} 表头/行错位 ${Math.abs(headerEdge - rowEdge)}px`);
      }
    }

    // 列宽可拖：向右拖 100px → 宽度 >360，档位从 name-only 升到两列。
    const separator = page.locator('[data-column-active="true"] [role="separator"]');
    const separatorBox = await separator.boundingBox();
    if (!separatorBox) {
      throw new Error("列宽拖拽柄无包围盒");
    }
    const startX = separatorBox.x + separatorBox.width / 2;
    const startY = separatorBox.y + separatorBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 100, startY, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              document.querySelector('[data-column-active="true"]')?.getBoundingClientRect()
                .width ?? 0,
          ),
        { timeout: 10000 },
      )
      .toBeGreaterThan(360);
    const widenedColumns = await page.evaluate(() => {
      const header = document.querySelector('[data-column-active="true"] [data-list-header]');
      return [...(header?.querySelectorAll("[data-column]") ?? [])]
        .filter((node) => node.getClientRects().length > 0)
        .map((node) => node.dataset.column);
    });
    if (!widenedColumns.includes("modified")) {
      throw new Error(`列宽拖拽后档位未升级：${widenedColumns.join(",")}`);
    }

    // ← 回父列：活动列恢复强选中；→ 回子列；Backspace 退列。
    await key("ArrowLeft", "ArrowLeft", 37);
    await expect
      .poll(async () => (await rowFlags("level1"))?.selected, { timeout: 10000 })
      .toBe(true);
    await key("ArrowRight", "ArrowRight", 39);
    await expect
      .poll(async () => (await rowFlags("level1"))?.selected, { timeout: 10000 })
      .toBe(false);
    await key("Backspace", "Backspace", 8);
    await expect.poll(columnCount, { timeout: 10000 }).toBe(1);

    // Enter 重新展开；再进入 level2，形成三级列。
    await key("Enter", "Enter", 13);
    await expect.poll(columnCount, { timeout: 10000 }).toBe(2);
    await clickRow("level2");
    await expect.poll(columnCount, { timeout: 10000 }).toBe(3);
    await expect(page.locator('[data-column-active="true"]')).toContainText("level2");
    await expect(
      page.locator('[data-column-active="true"] [data-column="name"]', { hasText: "deep.txt" }),
    ).toHaveCount(1, { timeout: 10000 });
  } finally {
    await page
      .getByRole("button", { name: nameOr(labels("browser.view.list")) })
      .click()
      .catch(() => {});
    await navigateToFixtureFirst(page, sessionInfo).catch(() => {});
    await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

/**
 * 票 #338 Quick Look：真机 Space 弹预览、Esc 关。
 *
 * 夹具自建一个文本文件；Space 是无修饰、有副作用的键，走 dispatchKeyUntil
 * 有界重发并以浮层出现为 verify（合成键偶发丢失，票 #361）。Esc 幂等可重发。
 * ←/→ 选区内切换与 Markdown 渲染由单测（App.quickLook.test.tsx）覆盖——真机
 * 用例只守「按键能开 / 能关」这两个不可替代 WebView 的环节，避免脆弱的多步
 * 选区断言失败后污染后续 smoke（首轮 CI 实锤的级联）。
 */
async function smokeQuickLook(page, sessionInfo) {
  const fixtureDir = resolve(sessionInfo.fixture);
  const caseDir = resolve(
    fixtureDir,
    "..",
    `ui-e2e-quick-look-${process.hrtime.bigint().toString(36)}`,
  );
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(join(caseDir, "a.txt"), "# 预览A\n\n正文A\n", "utf8");

  const session = await page.context().newCDPSession(page);
  const listbox = page.locator('[role="listbox"]').first();
  const overlay = page.locator('[data-testid="quick-look"]');

  try {
    await listbox.focus();
    await submitAddressBarPath(page, session, caseDir);
    await expect(listbox).toBeVisible({ timeout: 15000 });
    // 先确认真的进了自建目录，再按键——导航失败时的焦点/行号毫无意义。
    await expect(listbox).toContainText("a.txt", { timeout: 10000 });
    await listbox.focus();

    // 单选首行（Ctrl+Space 幂等守卫见 selectSingleRowZero）。
    await selectSingleRowZero(page, session);
    await dispatchKeyUntil(session, KEY_SPACE, {
      verify: (timeout) => expect(overlay).toBeVisible({ timeout }),
    });
    // 文本预览由 react-markdown 渲染 a.txt 的标题（CJK 文本跨 sniff 边界也须判型
    // 为 Text——第三轮 CI 实锤过 16 字节切断多字节字符被误判 Unsupported 的 bug）。
    await expect(overlay.locator("h1").first()).toHaveText("预览A", { timeout: 10000 });

    // Esc 幂等，缺省可重发；关闭后浮层不在 DOM（AnimatePresence 退场）。
    await dispatchKeyUntil(session, KEY_ESC, {
      verify: (timeout) => expect(overlay).toHaveCount(0, { timeout }),
    });
  } finally {
    // 无论断言在哪一步失败，都必须先关掉浮层——否则 z-50 遮罩拦截后续 smoke
    // 的鼠标点击（首轮 CI 实锤：本例失败后污染 pane-drag / filter 两例）。
    // 只发 Esc（幂等）；绝不手动 remove React 节点（会撕碎 Fiber 树，让后续
    // 用例在坏掉的 DOM 上无限等待）。
    await dispatchKey(session, KEY_ESC).catch(() => {});
    await session.detach().catch(() => {});
    rmSync(caseDir, { recursive: true, force: true });
  }
}

const SMOKES = [
  { name: "typical-500-rows", run: smokeTypicalRows },
  { name: "wheel-scroll-viewport", run: smokeWheelScroll },
  { name: "cdp-key-navigation", run: smokeKeyboard },
  { name: "quick-look-preview", run: smokeQuickLook },
  { name: "row-enter-no-replay", run: smokeRowEnterNoReplay },
  { name: "pane-drag-move-cross-pane", run: smokePaneDrag },
  { name: "filter-request-backend-paginated", run: smokeFilterBackend },
  { name: "rename-and-undo", run: smokeRenameUndo },
  { name: "delete-recycle-undo", run: smokeDeleteRecycleUndo },
  { name: "watch-realtime-appears-disappears", run: smokeWatchRealtime },
  { name: "error-state-denied-and-missing", run: smokeErrorStates },
  { name: "i18n-switch-live-render", run: smokeI18nSwitch },
  { name: "layout-columns-contrast", run: smokeLayoutMetrics },
  { name: "columns-view-navigation", run: smokeColumnsView },
  { name: "large-dir-options-bounded", run: smokeLargeDirOptionsBounded },
];

const FPS_CHECK_NAME = "fps-scroll-500";

/**
 * 票 #279：观测本体与 smoke 判读分离。
 *
 * 观测 job 的职责是产出帧率数据，不是给 smoke 当门禁。旧实现用 checks.some(fail)
 * 一刀切——fps-scroll-500 已 pass、只因 pane-drag 在组合时序下失败就 exit=1，
 * 观测数据形同虚设。分离口径：
 * - observe：退出码只看观测本体是否产出可信数据；smoke 失败聚合进 verdict.smoke，
 *   写 WARN 留痕但不判红（#264/#265 已覆盖 smoke 单独运行形态，组合残留另案）。
 * - gate / off：保持原语义，任何失败判红（本地硬门禁不放松）。
 */
function deriveVerdict(runs, fpsMode) {
  const smoke = runs.filter((run) => run.name !== FPS_CHECK_NAME && run.status === "fail");
  // 票 #174：flaky（重试转绿）不进失败集、不影响任何模式的退出码，只汇总留痕。
  const flaky = runs.filter((run) => run.name !== FPS_CHECK_NAME && run.status === "flaky");
  const fpsRun = runs.find((run) => run.name === FPS_CHECK_NAME) ?? null;
  const hasData = Boolean(fpsRun && fpsRun.fps && fpsRun.fps.frames >= MIN_CREDIBLE_FRAMES);

  if (fpsMode !== "observe") {
    return {
      mode: fpsMode,
      observation: fpsRun?.status ?? "not-run",
      smoke: smoke.map((run) => run.name),
      flaky: flaky.map((run) => run.name),
      basis: "any-failure-red",
      exitCode: runs.some((run) => run.status === "fail") ? EXIT_RED : EXIT_OK,
    };
  }

  return {
    mode: fpsMode,
    observation: hasData ? "data-produced" : "no-data",
    smoke: smoke.map((run) => run.name),
    flaky: flaky.map((run) => run.name),
    basis: "observation-only",
    // 无数据 = 量尺没出数（测量失败），仍红；只有 smoke 红不再拖垮观测。
    exitCode: hasData ? EXIT_OK : EXIT_RED,
  };
}

async function runChecks(options, sessionInfo, result) {
  let browser;
  let tracingStarted = false;

  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${sessionInfo.port}`, {
      timeout: 15000,
    });
    const pages = browser.contexts().flatMap((context) => context.pages());
    const page = pages.find((candidate) => candidate.url() !== "about:blank") ?? pages[0];
    if (!page) {
      throw new Error("CDP 未发现 page target");
    }

    const context = page.context();
    try {
      await context.tracing.start({ screenshots: true, snapshots: true, title: "buddyx-ui-e2e" });
      tracingStarted = true;
    } catch (error) {
      result.warnings.push(`trace 启动失败（降级为仅截图）：${error.message}`);
    }

    // 票 #173：invoke 录包器在任何用例开跑前安装（带自检）。当前 tauri 注入下
    // 包装不生效（探针证据见 installInvokeRecorder 注释与票评论）——此时红线
    // 扫描 skip + WARN 留痕，绝不假装全绿；未来 tauri 放开可写性时自动激活。
    const recorderAttempt = await installInvokeRecorder(page);
    invokeRecorderActive = recorderAttempt.installed;
    const ipc = {
      recorder: invokeRecorderActive ? "active" : "unavailable",
      recorderUnavailableReason: invokeRecorderActive ? null : recorderAttempt.reason,
      invokeRecords: 0,
      pathViolations: [],
    };
    if (!invokeRecorderActive) {
      result.warnings.push(`invoke 录包器不可用，红线扫描 skip：${recorderAttempt.reason}`);
    }
    const scanAndDrain = async (caseName) => {
      if (!invokeRecorderActive) {
        return;
      }
      const records = await drainInvokeRecords(page);
      ipc.invokeRecords += records.length;
      for (const record of records) {
        for (const violation of collectPathViolations(record)) {
          ipc.pathViolations.push({ case: caseName, ...violation });
        }
      }
    };

    // 票 #173：--repeat / --shuffle——乱序多轮连跑是隔离验收（用例互不污染）。
    // repeat>1 时用例名带 #r<轮> 后缀，截图 / trace / result 归因互不覆盖。
    const plan = [];
    for (let round = 0; round < options.repeat; round += 1) {
      const order = [...SMOKES];
      if (options.shuffle) {
        shuffleInPlace(order);
      }
      for (const smoke of order) {
        plan.push({
          ...smoke,
          name: options.repeat > 1 ? `${smoke.name}#r${round + 1}` : smoke.name,
        });
      }
    }

    // 失败证据落盘（截图 + trace 若在录）。重试前的失败带 #a<次> 后缀保留为 flake
    // 证据；final fail 沿用原无后缀名（既有归因文件名口径不变）。trace 停了就重启，
    // 重试 / 后续用例仍有自己的 trace（重启失败降级仅截图，同初始口径）。
    const captureFailureEvidence = async (evidenceName) => {
      const screenshot = join(options.artifacts, `${evidenceName}.png`);
      try {
        await page.screenshot({ path: screenshot });
        result.artifacts.screenshots.push(screenshot);
      } catch (shotError) {
        result.warnings.push(`失败截图落盘失败：${shotError.message}`);
      }
      if (tracingStarted) {
        const trace = join(options.artifacts, `${evidenceName}-trace.zip`);
        try {
          await context.tracing.stop({ path: trace });
          tracingStarted = false;
          result.artifacts.trace = trace;
        } catch (traceError) {
          result.warnings.push(`失败 trace 落盘失败：${traceError.message}`);
        }
      }
      if (!tracingStarted) {
        try {
          await context.tracing.start({
            screenshots: true,
            snapshots: true,
            title: "buddyx-ui-e2e",
          });
          tracingStarted = true;
        } catch (restartError) {
          result.warnings.push(`trace 重启失败（降级为仅截图）：${restartError.message}`);
        }
      }
    };

    // 票 #174：失败用例原位重试（--retry）。重试转绿记 status=flaky——不判红，由
    // ci-ticket.mjs 自动开 / 追跟踪票（flake 不挡合并，但每次留痕可追）；重试仍败
    // 才是 fail。skip 是中性结果（票 #173 @local），不参与重试。durationMs 为含
    // 重试的累计耗时。
    for (const smoke of plan) {
      const startedAt = Date.now();
      let attempt = 0;
      let entry = null;
      let firstFailureError = null;
      while (entry === null) {
        attempt += 1;
        try {
          await smoke.run(page, sessionInfo);
          entry = {
            name: smoke.name,
            status: attempt > 1 ? "flaky" : "pass",
            durationMs: Date.now() - startedAt,
            attempts: attempt,
          };
          if (firstFailureError !== null) {
            entry.error = firstFailureError;
          }
        } catch (error) {
          if (error instanceof SkipCheck) {
            const reason = error instanceof Error ? error.message : String(error);
            entry = {
              name: smoke.name,
              status: "skip",
              durationMs: Date.now() - startedAt,
              skipReason: reason,
            };
            result.warnings.push(`${smoke.name} 跳过：${reason}`);
          } else {
            const message = error instanceof Error ? error.message : String(error);
            firstFailureError ??= message;
            const evidenceName = attempt > 1 ? `${smoke.name}#a${attempt - 1}` : smoke.name;
            await captureFailureEvidence(evidenceName);
            if (attempt <= options.retry) {
              result.warnings.push(
                `${smoke.name} 第 ${attempt} 次失败，原位重试（--retry ${options.retry}）：${message.split("\n")[0]}`,
              );
              continue;
            }
            entry = {
              name: smoke.name,
              status: "fail",
              durationMs: Date.now() - startedAt,
              attempts: attempt,
              error: message,
            };
          }
        } finally {
          await scanAndDrain(smoke.name);
        }
      }
      result.checks.push(entry);
    }

    // 票 #245：帧率探针独立于 smoke —— gate 模式超预算判红（pnpm perf:fps），
    // observe 模式只把数字与警告写进 result.json（CI 观测 job），不影响退出码。
    if (options.fpsMode !== "off") {
      const startedAt = Date.now();
      const entry = { name: FPS_CHECK_NAME, status: "pass", durationMs: 0, fps: null };
      try {
        await navigateToFixtureFirst(page, sessionInfo);
        await setViewMode(page, "list");
        const stats = await fpsScrollProbe(page);
        let columnsStats = null;
        let columnsError = null;
        try {
          await setViewMode(page, "columns");
          columnsStats = await fpsScrollProbe(page, {
            selector: '[data-pane-tab-id][role="listbox"]',
          });
        } catch (error) {
          columnsError = error instanceof Error ? error.message : String(error);
          result.warnings.push(`列视图帧率探针失败：${columnsError}`);
        } finally {
          await setViewMode(page, "list").catch(() => {});
        }

        // 票 #339 验收 1：三场景交互态帧率——方向键 / 拖拽 / 拖列宽。每个独立
        // try/catch，单个场景失败只记该场景 error，不拖垮滚动基线数据；三场景
        // 全部达标才算整条 fps 门禁 pass。数据合并进同一 entry，deriveVerdict
        // 口径不变（仍只看 fps-scroll-500 这一条）。
        const interactionProbes = [
          { name: "arrowKeys", label: "方向键", run: fpsArrowKeysProbe },
          { name: "paneDrag", label: "拖拽", run: fpsPaneDragProbe },
          { name: "columnResize", label: "拖列宽", run: fpsColumnResizeProbe },
        ];
        const interactions = {};
        for (const probe of interactionProbes) {
          try {
            const s = await probe.run(page, sessionInfo);
            interactions[probe.name] = { ...s, pass: s.p95Ms <= s.budgetMs };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            interactions[probe.name] = { pass: false, error: message };
            result.warnings.push(`${probe.label}交互帧率探针失败：${message}`);
          } finally {
            // 场景可能停在列视图（拖列宽），复位到列表供后续扫描/用例。
            await setViewMode(page, "list").catch(() => {});
          }
        }
        const interactionsOk = Object.values(interactions).every((s) => s.pass === true);

        const ok = stats.p95Ms <= stats.budgetMs;
        const columnsOk = Boolean(columnsStats && columnsStats.p95Ms <= columnsStats.budgetMs);
        entry.durationMs = Date.now() - startedAt;
        entry.fps = {
          ...stats,
          mode: options.fpsMode,
          pass: ok && columnsOk && interactionsOk,
          columns: columnsStats
            ? { ...columnsStats, pass: columnsOk }
            : { pass: false, error: columnsError },
          interactions,
        };
        if (!ok || !columnsOk || !interactionsOk) {
          const details = [];
          if (!ok) {
            details.push(
              `列表 p95 ${stats.p95Ms.toFixed(1)}ms 超 ${stats.budgetMs.toFixed(2)}ms（${stats.refreshHz}Hz）`,
            );
          }
          if (!columnsOk) {
            details.push(
              columnsStats
                ? `列视图 p95 ${columnsStats.p95Ms.toFixed(1)}ms 超 ${columnsStats.budgetMs.toFixed(2)}ms（${columnsStats.refreshHz}Hz）`
                : `列视图探针失败：${columnsError}`,
            );
          }
          for (const probe of interactionProbes) {
            const s = interactions[probe.name];
            if (s.pass !== true) {
              details.push(
                s.error
                  ? `${probe.label}探针失败：${s.error}`
                  : `${probe.label} p95 ${s.p95Ms.toFixed(1)}ms 超 ${s.budgetMs.toFixed(2)}ms（${s.refreshHz}Hz）`,
              );
            }
          }
          const detail = `${details.join("；")}（预算=刷新周期+1ms，1000 项 + 动画全开，ADR-0008 §9.1/§9.4）`;
          if (options.fpsMode === "gate") {
            entry.status = "fail";
            entry.error = detail;
          } else {
            result.warnings.push(`帧率观测不达标：${detail}——观测模式不判红`);
          }
        }
      } catch (error) {
        const detail = `帧率探针测量失败：${error instanceof Error ? error.message : String(error)}`;
        entry.durationMs = Date.now() - startedAt;
        if (options.fpsMode === "gate") {
          entry.status = "fail";
          entry.error = detail;
        } else {
          // 测量失败在观测模式下也不判红，但必须留痕到 warnings。
          result.warnings.push(`${detail}——观测模式不判红`);
        }
      }
      result.checks.push(entry);
    }

    // fps 探针的滚动也会触发取页请求，一并纳入扫描；随后落终检。
    await scanAndDrain("(after-fps)");

    // 票 #173 红线 spec ②（coding-standards §7）：录包器扫全部 invoke 载荷，
    // 出现路径字符串即红。扫到的样本同时落 warnings，供排障看现场。
    // 录包器不可用时本检查 skip（平台限制，见票 #173 评论的探针记录），
    // 过滤 spec 的 >窗口夹具提供独立的「过滤在后端」证据链。
    result.ipc = ipc;
    if (!invokeRecorderActive) {
      result.checks.push({
        name: "invoke-payload-no-path",
        status: "skip",
        durationMs: 0,
        skipReason: `录包器不可用（平台限制）：${ipc.recorderUnavailableReason}`,
      });
    } else {
      const pathClean = ipc.pathViolations.length === 0;
      result.checks.push({
        name: "invoke-payload-no-path",
        status: pathClean ? "pass" : "fail",
        durationMs: 0,
        ...(pathClean
          ? {}
          : {
              error: `invoke 载荷发现 ${ipc.pathViolations.length} 处疑似路径字符串（路径只在 Rust 拼）`,
              violations: ipc.pathViolations.slice(0, 20),
            }),
      });
      if (!pathClean) {
        result.warnings.push(
          `录包器扫出路径字符串样本：${JSON.stringify(ipc.pathViolations.slice(0, 5))}`,
        );
      }
    }

    if (tracingStarted) {
      const trace = join(options.artifacts, "trace.zip");
      try {
        await context.tracing.stop({ path: trace });
        result.artifacts.trace = trace;
      } catch (error) {
        result.warnings.push(`trace 落盘失败：${error.message}`);
      }
    }
  } catch (error) {
    result.reason = `CDP 连接或目标选择失败：${error instanceof Error ? error.message : String(error)}`;
    return EXIT_MEASUREMENT_FAILED;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (error) {
        result.warnings.push(`断开 CDP 失败：${error.message}`);
      }
    }
  }

  const verdict = deriveVerdict(result.checks, options.fpsMode);
  result.verdict = verdict;
  if (verdict.mode === "observe" && verdict.smoke.length > 0) {
    result.warnings.push(
      `观测模式下 smoke 失败不判红（判读口径 observation-only）：${verdict.smoke.join(", ")}`,
    );
  }
  return verdict.exitCode;
}

function finish(result, options, code) {
  result.exitCode = code;
  result.finishedAt = new Date().toISOString();
  // 测量失败（exit 2）走的是 runChecks 之前的早退路径，没有 verdict——补一个如实标注，
  // 避免 result.json 在量尺失效时看起来像判读结论。
  if (!result.verdict) {
    result.verdict = {
      mode: options.fpsMode,
      observation: "not-measured",
      smoke: [],
      flaky: [],
      basis: "measurement-failed",
      exitCode: code,
    };
  }
  if (!result.reason) {
    const { observation, smoke, flaky } = result.verdict;
    if (code === EXIT_OK && smoke.length > 0) {
      result.reason = `观测数据已产出，smoke 失败 ${smoke.length} 项（观测模式不判红）`;
    } else if (code === EXIT_OK && flaky.length > 0) {
      result.reason = `全部 smoke 通过（${flaky.length} 项 flaky 重试转绿，ci-ticket 自动开跟踪票）`;
    } else if (code === EXIT_OK) {
      result.reason = "全部 smoke 通过";
    } else if (observation === "no-data") {
      result.reason = "观测本体未产出可信数据（帧数不足或测量失败）";
    } else {
      result.reason = "smoke 失败";
    }
  }
  writeJson(options.resultJson, result);
  const summary = result.checks.map((check) => `${check.name}=${check.status}`).join(" ");
  const { basis, observation, smoke, flaky } = result.verdict;
  const verdictTag = `verdict=${basis}/obs=${observation}/smoke=[${smoke.join(",")}]/flaky=[${flaky.join(",")}]`;
  process.stdout.write(
    `[ui-e2e] exit=${code} ${summary} ${verdictTag} result=${options.resultJson}\n`,
  );
  process.exitCode = code;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  mkdirSync(options.artifacts, { recursive: true });

  const result = {
    harness: "ui-e2e",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    exitCodeSemantics: "0 pass / 1 red / 2 measurement failed",
    reason: null,
    session: null,
    checks: [],
    verdict: null,
    ipc: null,
    artifacts: { trace: null, screenshots: [] },
    warnings: [],
  };

  let code = EXIT_MEASUREMENT_FAILED;
  try {
    const manifest = ensureTestBinary(options);
    result.build = {
      exe: manifest.exe,
      port: manifest.port,
      testExeSha256: manifest.testExeSha256,
      releaseExeSha256: manifest.releaseExeSha256,
    };
    const sessionJsonPath = join(options.artifacts, "session.json");
    const session = startSession(manifest, options, sessionJsonPath);
    if (session.status !== 0) {
      result.reason = `会话准备失败（exit ${session.status}）；见上方日志。`;
      code = EXIT_MEASUREMENT_FAILED;
    } else {
      let sessionInfo;
      try {
        // 兼容旧版 session.ps1 可能写入的 UTF-8 BOM（PowerShell 5.1 默认带 BOM）。
        sessionInfo = JSON.parse(readFileSync(sessionJsonPath, "utf8").replace(/^\uFEFF/, ""));
      } catch (error) {
        throw new Error(`会话 JSON 不可读：${error.message}`);
      }
      result.session = sessionInfo;
      code = await runChecks(options, sessionInfo, result);
    }
  } catch (error) {
    result.reason = `harness 异常：${error instanceof Error ? error.stack : String(error)}`;
    code = EXIT_MEASUREMENT_FAILED;
  } finally {
    const cleanup = stopSession();
    if (cleanup.status !== 0) {
      result.warnings.push(`清理进程退出码 ${cleanup.status}`);
    }
  }

  finish(result, options, code);
}

await main();
