/* global process, performance, requestAnimationFrame, setTimeout */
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
 */
async function submitAddressBarPath(page, session, dir) {
  const key = async (keyDef) => {
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...keyDef });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...keyDef });
  };
  await key({
    key: "l",
    code: "KeyL",
    windowsVirtualKeyCode: 76,
    nativeVirtualKeyCode: 76,
    modifiers: 2,
  });
  const addressInput = page.getByRole("textbox", {
    name: nameOr(labels("browser.address.edit")),
  });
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
  "  --fixture <dir>         覆盖 typical-1000 夹具路径",
  "  --build                 强制重新构建 CDP 测试二进制（默认复用 manifest）",
  "  --build-port <number>   重建时偏好端口；被占则自动另挑，跳过 9222",
  "  --fps <gate|observe|off>  1000 项滚动帧率探针（票 #245）。gate=本地硬门禁",
  "                          （预算=刷新周期+1ms 自适应，p95 超标判红，pnpm perf:fps）；",
  "                          observe=只出报告不判红（CI 观测 job）；off=不跑（默认）",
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

async function smokeTypicalRows(page) {
  // 夹具名进面包屑：先确认打开的是 typical-1000，再确认虚拟列表真的渲染了行。
  const location = page.locator('[aria-current="location"]').first();
  await expect(location).toHaveText(/typical-1000/, { timeout: 15000 });
  const listbox = page.locator('[role="listbox"]').first();
  await expect(listbox).toBeVisible({ timeout: 15000 });
  await expect
    .poll(() => listbox.locator('[role="option"][data-entry-index]').count(), {
      timeout: 15000,
      message: "typical-1000 夹具未渲染出列表行",
    })
    .toBeGreaterThan(0);
}

async function smokeWheelScroll(page) {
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

async function smokeKeyboard(page) {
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
  const enterTarget = resolve(fixtureDir, "..", "ui-e2e-enter-target");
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

async function fpsScrollProbe(page) {
  const listbox = page.locator('[role="listbox"]').first();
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

const SMOKES = [
  { name: "typical-1000-rows", run: smokeTypicalRows },
  { name: "wheel-scroll-viewport", run: smokeWheelScroll },
  { name: "cdp-key-navigation", run: smokeKeyboard },
  { name: "row-enter-no-replay", run: smokeRowEnterNoReplay },
  { name: "pane-drag-move-cross-pane", run: smokePaneDrag },
];

const FPS_CHECK_NAME = "fps-scroll-1000";

/**
 * 票 #279：观测本体与 smoke 判读分离。
 *
 * 观测 job 的职责是产出帧率数据，不是给 smoke 当门禁。旧实现用 checks.some(fail)
 * 一刀切——fps-scroll-1000 已 pass、只因 pane-drag 在组合时序下失败就 exit=1，
 * 观测数据形同虚设。分离口径：
 * - observe：退出码只看观测本体是否产出可信数据；smoke 失败聚合进 verdict.smoke，
 *   写 WARN 留痕但不判红（#264/#265 已覆盖 smoke 单独运行形态，组合残留另案）。
 * - gate / off：保持原语义，任何失败判红（本地硬门禁不放松）。
 */
function deriveVerdict(runs, fpsMode) {
  const smoke = runs.filter((run) => run.name !== FPS_CHECK_NAME && run.status === "fail");
  const fpsRun = runs.find((run) => run.name === FPS_CHECK_NAME) ?? null;
  const hasData = Boolean(fpsRun && fpsRun.fps && fpsRun.fps.frames >= MIN_CREDIBLE_FRAMES);

  if (fpsMode !== "observe") {
    return {
      mode: fpsMode,
      observation: fpsRun?.status ?? "not-run",
      smoke: smoke.map((run) => run.name),
      basis: "any-failure-red",
      exitCode: runs.some((run) => run.status === "fail") ? EXIT_RED : EXIT_OK,
    };
  }

  return {
    mode: fpsMode,
    observation: hasData ? "data-produced" : "no-data",
    smoke: smoke.map((run) => run.name),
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

    for (const smoke of SMOKES) {
      const startedAt = Date.now();
      try {
        await smoke.run(page, sessionInfo);
        result.checks.push({
          name: smoke.name,
          status: "pass",
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        result.checks.push({
          name: smoke.name,
          status: "fail",
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        const screenshot = join(options.artifacts, `${smoke.name}.png`);
        try {
          await page.screenshot({ path: screenshot });
          result.artifacts.screenshots.push(screenshot);
        } catch (shotError) {
          result.warnings.push(`失败截图落盘失败：${shotError.message}`);
        }
        if (tracingStarted) {
          const trace = join(options.artifacts, `${smoke.name}-trace.zip`);
          try {
            await context.tracing.stop({ path: trace });
            tracingStarted = false;
            result.artifacts.trace = trace;
          } catch (traceError) {
            result.warnings.push(`失败 trace 落盘失败：${traceError.message}`);
          }
        }
      }
    }

    // 票 #245：帧率探针独立于 smoke —— gate 模式超预算判红（pnpm perf:fps），
    // observe 模式只把数字与警告写进 result.json（CI 观测 job），不影响退出码。
    if (options.fpsMode !== "off") {
      const startedAt = Date.now();
      const entry = { name: FPS_CHECK_NAME, status: "pass", durationMs: 0, fps: null };
      try {
        const stats = await fpsScrollProbe(page);
        const ok = stats.p95Ms <= stats.budgetMs;
        entry.durationMs = Date.now() - startedAt;
        entry.fps = { ...stats, mode: options.fpsMode, pass: ok };
        if (!ok) {
          const detail = `p95 帧间隔 ${stats.p95Ms.toFixed(1)}ms 超 ${stats.budgetMs.toFixed(2)}ms（预算=刷新周期+1ms，实测 ${stats.refreshHz}Hz，1000 项 + 动画全开，ADR-0008 §9.1/§9.4）`;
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
      basis: "measurement-failed",
      exitCode: code,
    };
  }
  if (!result.reason) {
    const { observation, smoke } = result.verdict;
    if (code === EXIT_OK && smoke.length > 0) {
      result.reason = `观测数据已产出，smoke 失败 ${smoke.length} 项（观测模式不判红）`;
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
  const { basis, observation, smoke } = result.verdict;
  const verdictTag = `verdict=${basis}/obs=${observation}/smoke=[${smoke.join(",")}]`;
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
