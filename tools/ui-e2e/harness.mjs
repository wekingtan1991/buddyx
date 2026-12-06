/* global process */
// 票 #171：把一次性 CDP 探针升格为常驻 harness —— 真 WebView2 + 真 Rust 后端 + 真输入。
// 会话前置（锁屏守卫、孤儿清理、调试口激活）在 session.ps1；本文件只做连接与断言。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const HELP = [
  "用法：node tools/ui-e2e/harness.mjs [选项]",
  "  --artifacts <dir>       trace / 截图 / session.json / result.json 输出目录",
  "  --result-json <path>    json reporter 落盘路径",
  "  --fixture <dir>         覆盖 typical-1000 夹具路径",
  "  --build                 强制重新构建 CDP 测试二进制（默认复用 manifest）",
  "  --build-port <number>   重建时偏好端口；被占则自动另挑，跳过 9222",
  "",
  "调试口端口在构建期由 build-cdp-bin.mjs 用 tauri --config 烘焙进测试二进制，",
  "运行时从 manifest 读取；端口被占会明确拒绝，绝不盲连他人实例（9222 永久跳过）。",
  "退出码：0 通过 / 1 smoke 失败 / 2 测量失败（锁屏、启动失败、CDP 不可用、端口被占）。",
  "必须在解锁、窗口可见的前台会话运行；锁屏下 session.ps1 直接 exit 2，不出数。",
].join("\n");

function parseArgs(argv) {
  const options = {
    artifacts: DEFAULT_ARTIFACTS,
    resultJson: null,
    fixture: null,
    build: false,
    buildPort: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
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

const SMOKES = [
  { name: "typical-1000-rows", run: smokeTypicalRows },
  { name: "wheel-scroll-viewport", run: smokeWheelScroll },
  { name: "cdp-key-navigation", run: smokeKeyboard },
];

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
        await smoke.run(page);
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

  const failed = result.checks.some((check) => check.status === "fail");
  return failed ? EXIT_RED : EXIT_OK;
}

function finish(result, options, code) {
  result.exitCode = code;
  result.finishedAt = new Date().toISOString();
  if (!result.reason) {
    result.reason = code === EXIT_OK ? "全部 smoke 通过" : "smoke 失败";
  }
  writeJson(options.resultJson, result);
  const summary = result.checks.map((check) => `${check.name}=${check.status}`).join(" ");
  process.stdout.write(`[ui-e2e] exit=${code} ${summary} result=${options.resultJson}\n`);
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
