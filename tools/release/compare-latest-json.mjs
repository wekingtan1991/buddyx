#!/usr/bin/env node
// 票 #199：latest.json 逐字段比较——本地生成的预览 vs GitHub latest feed。
//
// 用于翻 feed 后确认「feed 指向的就是刚发布的那份 latest.json」：
// version / notes / pub_date / url / signature 任一不同即红。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
  const options = { expected: null, actual: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--expected" || flag === "--actual") {
      if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少取值`);
      index += 1;
      if (flag === "--expected") options.expected = value;
      if (flag === "--actual") options.actual = value;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(
        "用法：node tools/release/compare-latest-json.mjs --expected latest.json --actual feed.json\n",
      );
      process.exit(0);
    }
    throw new Error(`未知参数：${flag}`);
  }
  if (!options.expected || !options.actual) throw new Error("缺少 --expected / --actual");
  return options;
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

try {
  const options = parseArgs(process.argv.slice(2));
  const expected = JSON.parse(readFileSync(resolve(options.expected), "utf8"));
  const actual = JSON.parse(readFileSync(resolve(options.actual), "utf8"));
  const platform = "windows-x86_64";

  const checks = [
    ["version", expected.version, actual.version],
    ["notes", expected.notes, actual.notes],
    ["pub_date", expected.pub_date, actual.pub_date],
    ["url", expected.platforms?.[platform]?.url, actual.platforms?.[platform]?.url],
    [
      "signature",
      expected.platforms?.[platform]?.signature,
      actual.platforms?.[platform]?.signature,
    ],
  ];
  const mismatches = checks.filter(([, left, right]) => left !== right);

  if (mismatches.length > 0) {
    for (const [field, left, right] of mismatches) {
      process.stderr.write(
        `- ${field} 不一致\n  本地: ${JSON.stringify(left)}\n  feed: ${JSON.stringify(right)}\n`,
      );
    }
    fail(`latest feed 与本地 latest.json 有 ${mismatches.length} 处不一致`);
  }

  process.stdout.write(`OK: feed 与本地 latest.json 一致（version=${expected.version}）\n`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
