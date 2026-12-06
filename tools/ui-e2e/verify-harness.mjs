/* global process */
// 票 #171：harness 契约自检。不启应用、不需要前台会话，可在任意环境跑。
// 用法：node tools/ui-e2e/verify-harness.mjs
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const harness = readFileSync(join(HERE, "harness.mjs"), "utf8");
const session = readFileSync(join(HERE, "session.ps1"), "utf8");
const build = readFileSync(join(HERE, "build-cdp-bin.mjs"), "utf8");
const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));

const checks = [];
function check(name, pass) {
  checks.push({ name, pass: Boolean(pass) });
}

const playwrightVersion = pkg.devDependencies["@playwright/test"] ?? "";

check("Playwright 官方 connectOverCDP", harness.includes("chromium.connectOverCDP"));
check("真键事件走 Input.dispatchKeyEvent", harness.includes('"Input.dispatchKeyEvent"'));
check("三条 smoke 均用 expect.poll", (harness.match(/\.poll\s*\(/g) ?? []).length >= 3);
check("harness 无 sleep 式等待", !/\b(setTimeout|sleep|setInterval)\s*\(/.test(harness));
check(
  "退出码语义 0/1/2",
  harness.includes("EXIT_OK = 0") &&
    harness.includes("EXIT_RED = 1") &&
    harness.includes("EXIT_MEASUREMENT_FAILED = 2"),
);
check("json reporter 落盘", harness.includes("result.json") && harness.includes("JSON.stringify"));
check("锁屏守卫 exit 2", session.includes("LogonUI") && session.includes("Fail-Session -Code 2"));
check("孤儿 WebView2 按 com.buddyx.app 清理", session.includes("com.buddyx.app"));
check("exe 路径跟随 CARGO_TARGET_DIR", session.includes("CARGO_TARGET_DIR"));
check(
  "调试口由 build 期 --config 注入",
  build.includes("--config") && build.includes("additionalBrowserArgs"),
);
check(
  "构建用临时 config（tauri --config）",
  build.includes("tauri.cdp.conf.json") && build.includes('"--config"'),
);
check(
  "构建产物落 .scratch 不进源码 diff",
  build.includes(".scratch") && build.includes("BUILD_DIR"),
);
check("9222 永久跳过", build.includes("AVOID_PORTS") && build.includes("9222"));
check("端口被占自动另挑而非盲连", build.includes("pickPort") && build.includes("isFree"));
check(
  "发布二进制备份+还原并校验 SHA256",
  build.includes("BACKUP_EXE") && build.includes("sha256(BACKUP_EXE)"),
);
check(
  "启动前端口占用明确拒绝",
  session.includes("已被占用") && session.includes("拒绝盲连他人实例"),
);
check(
  "CDP 就绪后校验监听进程身份",
  session.includes("ownedByBuddyX") && session.includes("不属于 $identifier"),
);
check("运行时不依赖调试 env", !session.includes("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS ="));

const sessionLines = session.split(/\r?\n/);
const sleeps = sessionLines
  .map((line, index) => ({ line, index }))
  .filter(({ line }) => line.includes("Start-Sleep"));
check(
  "session 的 sleep 都落在有上限轮询内",
  sleeps.length > 0 &&
    sleeps.every(({ index }) =>
      sessionLines
        .slice(Math.max(0, index - 5), index + 1)
        .some((line) => line.includes("有上限轮询")),
    ),
);

check("Playwright 为稳定版（非 alpha/beta/rc）", /^\^\d+\.\d+\.\d+$/.test(playwrightVersion));
check("test:ui script 指向 harness", pkg.scripts["test:ui"] === "node tools/ui-e2e/harness.mjs");
check(
  "test:ui:build script 存在",
  pkg.scripts["test:ui:build"] === "node tools/ui-e2e/build-cdp-bin.mjs",
);
check(
  "harness 从 manifest 读取烘焙端口",
  harness.includes("manifest.port") && harness.includes("MANIFEST_PATH"),
);

const failures = checks.filter((entry) => !entry.pass);
process.stdout.write(`${JSON.stringify({ checks, failures: failures.length }, null, 2)}\n`);
process.exitCode = failures.length === 0 ? 0 : 1;
