#!/usr/bin/env node
// 票 #199：生成 updater 的 latest.json，并把「notes 单一真相源」做成可执行 gate。
//
// 约定：
//   - notes 与 Release body 用同一份 git-cliff 输出（release-notes.md），这里逐字写入 JSON；
//   - signature 必须是 .sig 文件内容（base64 文本），不是路径 / URL；
//   - url 指向该 tag 下已上传的安装包资产（版本化 URL，不依赖 latest）。
//
// --check 会回读刚写出的文件，逐字比较 notes 与源文件；不一致即退出 1。
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
  const options = {
    version: null,
    tag: null,
    notes: null,
    signature: null,
    repo: process.env.GITHUB_REPOSITORY ?? null,
    asset: null,
    out: "latest.json",
    pubDate: null,
    check: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      [
        "--version",
        "--tag",
        "--notes",
        "--signature",
        "--repo",
        "--asset",
        "--out",
        "--pub-date",
      ].includes(flag)
    ) {
      if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少取值`);
      index += 1;
      const key = flag.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      options[key] = value;
      continue;
    }
    if (flag === "--check") {
      options.check = true;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(
        "用法：node tools/release/make-latest-json.mjs --version 0.1.1 --tag v0.1.1 --notes release-notes.md --signature <setup.exe.sig> --asset <setup.exe> [--repo owner/repo] [--out latest.json] [--check]\n",
      );
      process.exit(0);
    }
    throw new Error(`未知参数：${flag}`);
  }
  for (const required of ["version", "tag", "notes", "signature", "repo", "asset"]) {
    if (!options[required])
      throw new Error(`缺少 --${required.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`);
  }
  return options;
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (!/^\d+\.\d+\.\d+$/.test(options.version)) {
    throw new Error(`version 不是稳定版 X.Y.Z：${options.version}`);
  }
  if (options.tag !== `v${options.version}`) {
    throw new Error(`tag ${options.tag} 与 version ${options.version} 不一致`);
  }

  const notesText = readFileSync(resolve(options.notes), "utf8");
  if (notesText.trim().length === 0) {
    throw new Error(`notes 为空：${options.notes}`);
  }
  const signatureText = readFileSync(resolve(options.signature), "utf8").trim();
  const signatureInner = Buffer.from(signatureText, "base64").toString("utf8");
  if (!signatureInner.startsWith("untrusted comment:")) {
    throw new Error(`signature 不是 Tauri 的 base64 minisign 内容：${options.signature}`);
  }

  const url = `https://github.com/${options.repo}/releases/download/${encodeURIComponent(
    options.tag,
  )}/${encodeURIComponent(options.asset)}`;
  if (!url.startsWith("https://")) throw new Error(`url 必须是 HTTPS：${url}`);

  const latest = {
    version: options.version,
    notes: notesText,
    pub_date: options.pubDate ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: {
      "windows-x86_64": {
        signature: signatureText,
        url,
      },
    },
  };

  const outPath = resolve(options.out);
  writeFileSync(outPath, `${JSON.stringify(latest, null, 2)}\n`, "utf8");

  if (options.check) {
    const written = JSON.parse(readFileSync(outPath, "utf8"));
    if (written.notes !== notesText) {
      fail("latest.json 的 notes 与 release-notes.md 不逐字一致");
    }
    if (written.platforms?.["windows-x86_64"]?.signature !== signatureText) {
      fail("latest.json 的 signature 不是 .sig 文件内容");
    }
    if (written.version !== options.version) {
      fail("latest.json 的 version 与输入不一致");
    }
  }

  const sha256 = createHash("sha256").update(readFileSync(outPath)).digest("hex");
  process.stdout.write(`latest.json: ${outPath}\n`);
  process.stdout.write(`version=${options.version} sha256=${sha256}\n`);
  process.stdout.write(`url=${url}\n`);
  if (options.check) process.stdout.write("notes / signature 回读逐字一致。\n");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
