/* global process */
// 票 #171 方案 A：构建「测试专用」CDP 二进制。
// 调试口在 build 期由 tauri --config 注入 app.windows[0].additionalBrowserArgs 烘焙进二进制；
// 端口在构建前挑选，绝不复用默认 9222（可能被其他会话的 buddy-edge-test 占用）。
//
// 发布二进制零改动：构建前把 <CARGO_TARGET_DIR>/release/buddyx.exe 备份一次，
// 构建后把带 CDP 的 exe 复制到 .scratch 下的测试路径，再把发布 exe 原样还原并校验 SHA256。
// 临时 config、测试 exe、manifest 全部落在 .scratch/ui-e2e/cdp-build/（gitignore），不进产品源码 diff。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const BUILD_DIR = join(REPO_ROOT, ".scratch", "ui-e2e", "cdp-build");
const CONFIG_PATH = join(BUILD_DIR, "tauri.cdp.conf.json");
const MANIFEST_PATH = join(BUILD_DIR, "manifest.json");
const TEST_EXE = join(BUILD_DIR, "buddyx-cdp.exe");
const BACKUP_EXE = join(BUILD_DIR, "release-backup.exe");
const CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR || join(REPO_ROOT, "src-tauri", "target");
const RELEASE_EXE = join(CARGO_TARGET_DIR, "release", "buddyx.exe");

// 9222 固定让给其他会话的 headless Edge（buddy-edge-test），本 harness 从不使用它。
const AVOID_PORTS = new Set([9222]);
const PREFERRED_START = 9333;
const PREFERRED_END = 9999;

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isFree(port) {
  return new Promise((resolveFree) => {
    const server = createServer();
    server.once("error", () => resolveFree(false));
    server.listen(port, () => {
      server.close(() => resolveFree(true));
    });
  });
}

async function pickPort(preferred) {
  if (Number.isInteger(preferred) && !AVOID_PORTS.has(preferred) && (await isFree(preferred))) {
    return preferred;
  }
  for (let port = PREFERRED_START; port <= PREFERRED_END; port += 1) {
    if (AVOID_PORTS.has(port)) continue;
    if (await isFree(port)) return port;
  }
  throw new Error("9333-9999 内找不到空闲端口；拒绝盲连他人实例");
}

function parseArgs(argv) {
  let preferred = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--port 缺少取值");
      preferred = Number(value);
      i += 1;
      continue;
    }
    throw new Error(`未知参数：${argv[i]}`);
  }
  if (preferred !== null && (!Number.isInteger(preferred) || preferred <= 0 || preferred > 65535)) {
    throw new Error(`--port 非法：${preferred}`);
  }
  return { preferred };
}

async function main() {
  const { preferred } = parseArgs(process.argv.slice(2));
  mkdirSync(BUILD_DIR, { recursive: true });

  if (!existsSync(RELEASE_EXE)) {
    throw new Error(`找不到发布二进制 ${RELEASE_EXE}，请先 pnpm tauri build --no-bundle`);
  }

  const port = await pickPort(preferred);
  const injectedArgs = `--remote-debugging-port=${port} --remote-allow-origins=*`;
  // 只注入需要覆盖的键；tauri --config 按 key 深合并，其余窗口/安全配置沿用产品配置。
  writeFileSync(
    CONFIG_PATH,
    `${JSON.stringify({ app: { windows: [{ additionalBrowserArgs: injectedArgs }] } }, null, 2)}\n`,
    "utf8",
  );

  // 首次构建保存一份原始发布 exe；后续失败也不覆盖，保证「还原源」始终是干净的发布二进制。
  if (!existsSync(BACKUP_EXE)) copyFileSync(RELEASE_EXE, BACKUP_EXE);
  const releaseSha = sha256(BACKUP_EXE);

  let testSha;
  let restoreError = null;
  try {
    process.stdout.write(`[ui-e2e] 空闲端口=${port}，临时 config=${CONFIG_PATH}\n`);
    process.stdout.write("[ui-e2e] 构建测试专用二进制（约数分钟）…\n");
    // Windows 上 pnpm 是 pnpm.cmd shim，spawnSync 不经 shell 会 ENOENT；shell:true 才解析得到。
    const build = spawnSync(
      "pnpm",
      ["tauri", "build", "--no-bundle", "--ci", "--config", CONFIG_PATH],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: "inherit",
        shell: process.platform === "win32",
      },
    );
    if (build.error) throw new Error(`tauri build 启动失败：${build.error.message}`);
    if (build.status !== 0) throw new Error(`tauri build 失败（exit ${build.status}）`);

    copyFileSync(RELEASE_EXE, TEST_EXE);
    testSha = sha256(TEST_EXE);
  } finally {
    // 无论如何都把发布二进制还原并校验，确保发布产物零改动；不在 finally 里 throw（no-unsafe-finally）。
    try {
      copyFileSync(BACKUP_EXE, RELEASE_EXE);
      const restored = sha256(RELEASE_EXE);
      if (restored !== releaseSha) {
        restoreError = new Error(`发布二进制还原校验失败：${restored} != ${releaseSha}`);
      } else {
        process.stdout.write(`[ui-e2e] 发布二进制已还原并校验 SHA256=${releaseSha}\n`);
      }
    } catch (error) {
      restoreError = error;
    }
  }
  if (restoreError) throw restoreError;

  writeFileSync(
    MANIFEST_PATH,
    `${JSON.stringify(
      {
        harness: "ui-e2e-cdp-build",
        builtAt: new Date().toISOString(),
        exe: TEST_EXE,
        port,
        injectedArgs,
        config: CONFIG_PATH,
        testExeSha256: testSha,
        releaseExeSha256: releaseSha,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  process.stdout.write(`[ui-e2e] 测试二进制=${TEST_EXE} 端口=${port} manifest=${MANIFEST_PATH}\n`);
}

await main();
