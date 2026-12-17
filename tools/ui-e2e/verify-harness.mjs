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
const ciTicket = readFileSync(join(HERE, "ci-ticket.mjs"), "utf8");
const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));

const checks = [];
function check(name, pass) {
  checks.push({ name, pass: Boolean(pass) });
}

const playwrightVersion = pkg.devDependencies["@playwright/test"] ?? "";

check("Playwright 官方 connectOverCDP", harness.includes("chromium.connectOverCDP"));
check("真键事件走 Input.dispatchKeyEvent", harness.includes('"Input.dispatchKeyEvent"'));
check("三条 smoke 均用 expect.poll", (harness.match(/\.poll\s*\(/g) ?? []).length >= 3);
// 票 #279：#245 的 fps 探针用 setTimeout(resolve, 250) 做有界滚轮步进（不是等待条件），
// 旧检查把所有 setTimeout 一律判为 sleep 式等待，自 #245 起恒红。精确化：允许且只允
// 许这一处有界步进；smoke 里新增任何 sleep / setInterval / 其它 setTimeout 仍判红。
const timeouts = harness.match(/\bsetTimeout\s*\([^)]*\)/g) ?? [];
const boundedStep = "setTimeout(resolve, 250)";
check(
  "harness 无 sleep 式等待（fps 有界步进除外）",
  timeouts.length > 0 &&
    timeouts.every((call) => call === boundedStep) &&
    !/\b(sleep|setInterval)\s*\(/.test(harness),
);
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

// 票 #279：观测与 smoke 判读分离——observe 模式的退出码只看观测本体是否出数。
check("判读分离有 deriveVerdict 单一口径", harness.includes("function deriveVerdict"));
check(
  "observe 模式判读口径 observation-only",
  harness.includes('basis: "observation-only"') &&
    harness.includes("exitCode: hasData ? EXIT_OK : EXIT_RED"),
);
check(
  "observe 模式 smoke 失败不进退出码，只落 verdict/warn",
  harness.includes("verdict.smoke") &&
    harness.includes("observation-only）：") &&
    !harness.includes("return failed ? EXIT_RED : EXIT_OK"),
);
check(
  "result.json 落 verdict 字段",
  harness.includes("result.verdict = verdict") && harness.includes("verdict: null"),
);

// 票 #339 验收 1：三场景交互态帧率探针挂同一 fps 门禁——少一个即红，防回退。
check(
  "三场景交互帧率探针挂 fps 门禁（票 #339）",
  harness.includes("fpsInteractProbe") &&
    ["fpsArrowKeysProbe", "fpsPaneDragProbe", "fpsColumnResizeProbe"].every((name) =>
      harness.includes(`async function ${name}`),
    ) &&
    harness.includes("interactionsOk") &&
    harness.includes("entry.fps") &&
    harness.includes("interactions,"),
);

// 票 #279：pane-drag 前置隔离 + 地址栏导航竞态修复。
check(
  "pane-drag 自建夹具前置导航",
  harness.includes("pane-drag 前置导航未回到夹具目录") &&
    harness.includes("submitAddressBarPath(page, session, fixtureDir)"),
);
check(
  "地址栏导航校验全选落地后输入（消除 select 竞态）",
  harness.includes("input.selectionStart === 0") &&
    harness.includes("input.selectionEnd === input.value.length") &&
    harness.includes("toHaveValue(dir"),
);

// 票 #174：flake 自动闭环——harness 重试 + flaky 状态 + ci-ticket 跟踪票链路。
check(
  "--retry 有界校验（0..=3）",
  harness.includes('"--retry"') && harness.includes("--retry 需要整数 0..=3"),
);
check(
  "重试转绿记 flaky、不影响退出码",
  harness.includes('"flaky"') &&
    harness.includes("flaky: flaky.map") &&
    harness.includes('run.status === "flaky"') &&
    !harness.includes('status === "flaky" ? EXIT_RED'),
);
check("失败尝试证据带 #a 后缀保留", harness.includes("#a${attempt - 1}"));
check(
  "ci-ticket 判定输入是 result.json 的机器字段",
  ciTicket.includes('status !== "flaky"') && ciTicket.includes("collectFlaky"),
);
check(
  "ci-ticket 自测路径存在（CI 每跑演练判定链路）",
  ciTicket.includes('"--self-test"') && ciTicket.includes("runSelfTest"),
);
check(
  "ci-ticket 本地不自动开票（CI 守卫）",
  ciTicket.includes("GITHUB_ACTIONS") && ciTicket.includes("--dry-run"),
);
check(
  "ci-ticket shell 模式给含空格参数加引号（首个真 flake 拆参实锤）",
  ciTicket.includes('replace(/"/g') && ciTicket.includes("shell: true"),
);

// 票 #175：P0 场景扩面——六条新用例在册 + 拒读夹具 ACL 恢复 + 软渲染断言口径。
check(
  "P0 扩面用例在册（票 #175）",
  [
    "rename-and-undo",
    "delete-recycle-undo",
    "watch-realtime-appears-disappears",
    "error-state-denied-and-missing",
    "i18n-switch-live-render",
    "layout-columns-contrast",
  ].every((name) => harness.includes(`name: "${name}"`)),
);
check(
  "拒读夹具 ACL 用后复位（icacls /deny + /reset）",
  harness.includes('"/deny"') && harness.includes('"/reset"'),
);
check("watch 用例不发手动刷新（红线自证注释）", harness.includes("全程不发 Ctrl+R"));
check(
  "watch 用例走隔离目录（虚拟列表可见窗口内，不在夹具根）",
  harness.includes("ui-e2e-case-watch"),
);
check(
  "delete 用例先核验回收站 $I 再撤销（不可用环境如实 skip）",
  harness.includes("findTrashedRecord") &&
    harness.includes("$Recycle.Bin") &&
    harness.includes("删除后回收站未见对应 $I 记录"),
);
check(
  "布局对比度走 computed style（软渲染稳定，无像素 diff）",
  harness.includes("contrastRatio") && harness.includes("getComputedStyle"),
);

const failures = checks.filter((entry) => !entry.pass);
process.stdout.write(`${JSON.stringify({ checks, failures: failures.length }, null, 2)}\n`);
process.exitCode = failures.length === 0 ? 0 : 1;
