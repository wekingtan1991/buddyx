#!/usr/bin/env node
// 票 #199：notes 与 Release body 逐字一致 gate（只忽略行尾空行）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
  const options = { notes: null, body: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--notes" || flag === "--body") {
      if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少取值`);
      index += 1;
      if (flag === "--notes") options.notes = value;
      if (flag === "--body") options.body = value;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(
        "用法：node tools/release/compare-notes.mjs --notes release-notes.md --body release-body.txt\n",
      );
      process.exit(0);
    }
    throw new Error(`未知参数：${flag}`);
  }
  if (!options.notes || !options.body) throw new Error("缺少 --notes / --body");
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  const notes = readFileSync(resolve(options.notes), "utf8").replace(/(\r?\n)+$/, "");
  const body = readFileSync(resolve(options.body), "utf8").replace(/(\r?\n)+$/, "");
  if (notes !== body) {
    process.stderr.write(
      `ERROR: notes 与 Release body 不一致（notes ${notes.length} 字符，body ${body.length} 字符）\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`OK: notes 与 Release body 逐字一致（${notes.length} 字符）\n`);
} catch (error) {
  process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
