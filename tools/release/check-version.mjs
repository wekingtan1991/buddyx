#!/usr/bin/env node
// 票 #199：发布版本单一校验。
//
// tag（vX.Y.Z）必须同时等于三处版本号：
//   package.json / src-tauri/Cargo.toml([package]) / src-tauri/tauri.conf.json
//
// 任一处不一致即红——版本对不上时，NSIS 文件名、latest.json 与 tag 会互相矛盾，
// 已装用户拿到的包和 feed 宣布的版本不是同一个。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const STABLE_SEMVER = /^\d+\.\d+\.\d+$/;

function parseArgs(argv) {
  const options = { root: process.cwd(), tag: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--tag") {
      if (!value || value.startsWith("--")) throw new Error("--tag 缺少取值");
      options.tag = value;
      index += 1;
      continue;
    }
    if (flag === "--root") {
      if (!value || value.startsWith("--")) throw new Error("--root 缺少取值");
      options.root = value;
      index += 1;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(
        "用法：node tools/release/check-version.mjs --tag v0.1.1 [--root <repo>]\n",
      );
      process.exit(0);
    }
    throw new Error(`未知参数：${flag}`);
  }
  return options;
}

function readCargoPackageVersion(text) {
  const lines = text.split(/\r?\n/);
  let inPackage = false;
  for (const line of lines) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (section) {
      inPackage = section[1].trim() === "package";
      continue;
    }
    if (!inPackage) continue;
    const match = line.match(/^\s*version\s*=\s*"([^"]+)"\s*$/);
    if (match) return match[1];
  }
  throw new Error("Cargo.toml 的 [package] 段找不到 version");
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

try {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(options.root);

  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  const tauri = JSON.parse(readFileSync(resolve(root, "src-tauri/tauri.conf.json"), "utf8"));
  const cargo = readCargoPackageVersion(
    readFileSync(resolve(root, "src-tauri/Cargo.toml"), "utf8"),
  );

  const versions = [
    ["package.json", pkg.version],
    ["src-tauri/Cargo.toml", cargo],
    ["src-tauri/tauri.conf.json", tauri.version],
  ];
  for (const [file, version] of versions) {
    if (typeof version !== "string" || !STABLE_SEMVER.test(version)) {
      fail(`${file} 的版本不是稳定版 X.Y.Z：${JSON.stringify(version)}`);
    }
  }

  const unique = new Set(versions.map(([, version]) => version));
  if (unique.size !== 1) {
    const detail = versions.map(([file, version]) => `${file}=${version}`).join(" / ");
    fail(`三处版本号不一致：${detail}`);
  }
  const version = versions[0][1];

  if (options.tag !== null) {
    if (!/^v\d/.test(options.tag)) {
      fail(`tag 必须以 v 开头：${options.tag}`);
    }
    const match = options.tag.match(/^v(\d+\.\d+\.\d+)$/);
    if (!match) {
      fail(`只接受稳定 tag（vX.Y.Z，不带预发布后缀）：${options.tag}`);
    }
    if (match[1] !== version) {
      fail(
        `tag ${options.tag} 与仓库版本 ${version} 不一致；发版前先把三处版本号一起改成 ${match[1]}`,
      );
    }
  }

  process.stdout.write(`version=${version}\n`);
  process.stdout.write(`tag=v${version}\n`);
  process.stdout.write("三处版本号一致。\n");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
