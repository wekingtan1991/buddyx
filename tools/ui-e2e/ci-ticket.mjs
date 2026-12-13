/* global process */
// 票 #174：ui-e2e flake 自动闭环。
// 读 harness result.json，把「同用例原位重试后转绿」的 flaky 用例自动开 / 追 GitHub
// 跟踪票（复用评审闭环惯例：人只定优先级，票由 CI 开、内容结构固定）。job 本身不因
// flaky 判红——隔离的含义是 flake 不挡合并、但每次出现都留痕可追。
//
// 判定输入只有 result.json 的机器字段（status=flaky），不读散文。gh 调用一律走
// payload 文件 + `gh api --input`（中文正文的既定做法，见项目记忆），spawnSync 不经
// shell，不吃 cmd 引号坑。
//
// 自测：`--self-test` 用伪造 result 走完整判定 / payload 生成路径（不触网络、不启
// 应用、秒级），CI 里每次跑，判定链路坏了当场红而不是等真 flake 时才发现。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_PER_CASE_TICKETS = 3; // 归并后超过则并成一张汇总票，防系统性 flake 刷屏
const ERROR_SNIPPET_CHARS = 800;

function parseArgs(argv) {
  const options = { resultJson: null, runUrl: null, sha: null, selfTest: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--result") {
      if (!value || value.startsWith("--")) throw new Error("--result 缺少取值");
      options.resultJson = value;
      index += 1;
      continue;
    }
    if (flag === "--run-url") {
      if (!value || value.startsWith("--")) throw new Error("--run-url 缺少取值");
      options.runUrl = value;
      index += 1;
      continue;
    }
    if (flag === "--sha") {
      if (!value || value.startsWith("--")) throw new Error("--sha 缺少取值");
      options.sha = value;
      index += 1;
      continue;
    }
    if (flag === "--self-test") {
      options.selfTest = true;
      continue;
    }
    if (flag === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    throw new Error(`未知参数：${flag}`);
  }
  return options;
}

// repeat 轮次后缀只是 harness 内的归因名，跟踪票按裸用例名去重归并。
export function canonicalCaseName(name) {
  return name.replace(/#r\d+$/, "");
}

// 同名 flaky（跨 repeat 轮）并成一条：rawNames 留全，attempts / 耗时取最大，
// 错误留第一条非空（截断）。返回按首次出现顺序排列。
export function collectFlaky(result) {
  const byName = new Map();
  for (const check of result.checks || []) {
    if (check.status !== "flaky") continue;
    const name = canonicalCaseName(check.name);
    const merged = byName.get(name) || {
      name,
      rawNames: [],
      attempts: 0,
      durationMs: 0,
      error: "",
    };
    merged.rawNames.push(check.name);
    merged.attempts = Math.max(merged.attempts, check.attempts || 0);
    merged.durationMs = Math.max(merged.durationMs, check.durationMs || 0);
    if (!merged.error && typeof check.error === "string" && check.error) {
      merged.error = check.error.slice(0, ERROR_SNIPPET_CHARS);
    }
    byName.set(name, merged);
  }
  return [...byName.values()].map((item) => ({ ...item, attempts: item.attempts || null }));
}

function issueTitleFor(group) {
  return group.length === 1
    ? `ui-e2e flake: ${group[0].name}`
    : `ui-e2e flake: ${group.length} 用例同跑反复（汇总票）`;
}

// 开票前检索同名开放跟踪票；逐票用精确短语，汇总票用「汇总票」锚词避免误并逐票。
function searchQueryFor(group) {
  return group.length === 1
    ? `"ui-e2e flake: ${group[0].name}" in:title`
    : "ui-e2e flake 汇总票 in:title";
}

function buildBody(group, meta) {
  const lines = [];
  lines.push("## ui-e2e flake 自动跟踪（票 #174 闭环）");
  lines.push("");
  lines.push("- 观测来源：" + (meta.runUrl || "（本地，无 run url）"));
  lines.push("- 提交：" + (meta.sha || "（未知）"));
  lines.push(
    "- 表现：首跑失败，同用例原位重试后转绿（result.json `status=flaky`），CI job 未判红。",
  );
  lines.push("");
  for (const item of group) {
    lines.push(`### ${item.rawNames.join(" / ")}`);
    lines.push("");
    lines.push(`- 尝试次数：${item.attempts ?? "未知"}；含重试累计耗时 ${item.durationMs}ms`);
    if (item.error) {
      lines.push("- 首跑错误（截断）：");
      lines.push("");
      lines.push("```text");
      lines.push(item.error);
      lines.push("```");
    }
    lines.push("");
  }
  lines.push("## 人工项");
  lines.push("");
  lines.push(
    "只定优先级，不扩范围：环境 / 时序敏感 → 修 harness 等待；疑似产品回归 → 另开产品票并把本票指过去。",
  );
  lines.push("修复后直接关本票；本票由 CI 自动开出与追加评论，无需人工编辑结构。");
  return lines.join("\n");
}

function gh(args, env) {
  // Windows 走 shell 才能从 PATH 解析 gh.exe；但 shell 模式把参数按空格拼回命令
  // 行，含空格的参数会被 cmd 拆散——首个真 flake 实锤：--search 的查询词
  // `ui-e2e flake: <用例> in:title` 拆出裸 `in:title` 被当未知 flag。含空格 /
  // 引号的参数自带引号，内层引号按 MSVCRT 规则转义（gh 是 Go 程序按此解析）。
  // win32 直接传整串命令（本就在构造 shell 形态，同时避开 Node 22 的 DEP0190）。
  if (process.platform === "win32") {
    const command = `gh ${args
      .map((arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
      .join(" ")}`;
    return spawnSync(command, { encoding: "utf8", env, shell: true });
  }
  return spawnSync("gh", args, { encoding: "utf8", env });
}

function ghJson(args, env) {
  const run = gh(args, env);
  if (run.status !== 0)
    throw new Error(`gh ${args[0]} 失败（exit ${run.status}）：${(run.stderr || "").trim()}`);
  return JSON.parse(run.stdout);
}

// 写 payload 文件 + gh api --input：中文正文不经命令行（项目记忆的既定做法）。
function ghApiInput(endpoint, payloadObject, env, scratchDir) {
  const payloadPath = join(
    scratchDir,
    `payload-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`,
  );
  writeFileSync(payloadPath, JSON.stringify(payloadObject), "utf8");
  const run = gh(["api", endpoint, "--input", payloadPath], env);
  rmSync(payloadPath, { force: true });
  if (run.status !== 0)
    throw new Error(`gh api ${endpoint} 失败（exit ${run.status}）：${(run.stderr || "").trim()}`);
  return JSON.parse(run.stdout);
}

function findOpenTrackingIssue(query, env) {
  const issues = ghJson(
    [
      "issue",
      "list",
      "--state",
      "open",
      "--search",
      query,
      "--json",
      "number,title",
      "--limit",
      "5",
    ],
    env,
  );
  return issues.length > 0 ? issues[0] : null;
}

function commentPayload(group, meta) {
  return { body: `再观测一次（自动追加）：\n\n${buildBody(group, meta)}` };
}

function createPayload(group, meta) {
  return { title: issueTitleFor(group), body: buildBody(group, meta), labels: [] };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.selfTest) {
    runSelfTest();
    return;
  }
  if (!options.resultJson) throw new Error("需要 --result <result.json>（或 --self-test）");

  const result = JSON.parse(readFileSync(options.resultJson, "utf8"));
  const flaky = collectFlaky(result);
  const suiteMs =
    result.finishedAt && result.startedAt
      ? Date.parse(result.finishedAt) - Date.parse(result.startedAt)
      : null;
  process.stdout.write(
    `[ci-ticket] suite 耗时 ${suiteMs === null ? "未知" : `${(suiteMs / 1000).toFixed(1)}s`}，flaky ${flaky.length} 条\n`,
  );
  for (const item of flaky) {
    process.stdout.write(`[ci-ticket] flaky: ${item.name}（${item.rawNames.join(" / ")}）\n`);
  }
  if (flaky.length === 0) return;

  if (process.env.GITHUB_ACTIONS !== "true" && !options.dryRun) {
    throw new Error("本地跑检测到 flaky：加 --dry-run 只看载荷，不要在本地自动开票");
  }

  const meta = { runUrl: options.runUrl, sha: options.sha };
  const scratchDir = mkdtempSync(join(tmpdir(), "buddyx-ci-ticket-"));
  try {
    if (options.dryRun) {
      process.stdout.write(`[ci-ticket] DRY 标题：${issueTitleFor(flaky)}\n`);
      process.stdout.write(`[ci-ticket] DRY 检索：${searchQueryFor(flaky)}\n`);
      process.stdout.write(`${buildBody(flaky, meta)}\n`);
      return;
    }

    const env = { ...process.env };
    // 少量 flaky 逐票开（可按用例名检索）；扎堆时并一张汇总票防刷屏。
    const groups = flaky.length <= MAX_PER_CASE_TICKETS ? flaky.map((item) => [item]) : [flaky];
    for (const group of groups) {
      const existing = findOpenTrackingIssue(searchQueryFor(group), env);
      if (existing) {
        ghApiInput(
          `/repos/${process.env.GH_REPO}/issues/${existing.number}/comments`,
          commentPayload(group, meta),
          env,
          scratchDir,
        );
        process.stdout.write(`[ci-ticket] 已在既有跟踪票 #${existing.number} 追加观测\n`);
      } else {
        const created = ghApiInput(
          `/repos/${process.env.GH_REPO}/issues`,
          createPayload(group, meta),
          env,
          scratchDir,
        );
        process.stdout.write(`[ci-ticket] 已开跟踪票 #${created.number}：${created.title}\n`);
      }
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function runSelfTest() {
  // 覆盖五条判定路径：无 flaky / 单例 / repeat 后缀归并 / 错误截断 / 超阈值汇总。
  const cases = [
    { checks: [{ name: "a", status: "pass" }], expectCount: 0 },
    {
      checks: [
        {
          name: "wheel-scroll-viewport",
          status: "fail",
          attempts: 1,
          durationMs: 900,
          error: "boom",
        },
        { name: "wheel-scroll-viewport", status: "pass", attempts: 2, durationMs: 800 },
        {
          name: "cdp-key-navigation",
          status: "flaky",
          attempts: 2,
          durationMs: 700,
          error: "x".repeat(2000),
        },
      ],
      expectCount: 1,
      expectName: "cdp-key-navigation",
      expectMaxAttempts: 2,
      expectTruncated: true,
    },
    {
      checks: [
        { name: "a#r1", status: "flaky", attempts: 2 },
        { name: "a#r2", status: "flaky", attempts: 3 },
      ],
      expectCount: 1,
      expectName: "a",
      expectMaxAttempts: 3,
    },
    {
      checks: Array.from({ length: 5 }, (_, i) => ({
        name: `case-${i}`,
        status: "flaky",
        attempts: 2,
      })),
      expectCount: 5,
      expectUmbrella: true,
    },
  ];
  for (const scenario of cases) {
    const flaky = collectFlaky({ checks: scenario.checks });
    if (flaky.length !== scenario.expectCount) {
      throw new Error(
        `self-test: flaky 数不符，预期 ${scenario.expectCount}，实际 ${flaky.length}`,
      );
    }
    if (scenario.expectName && flaky[0] && flaky[0].name !== scenario.expectName) {
      throw new Error(
        `self-test: 归并名不符，预期 ${scenario.expectName}，实际 ${flaky[0] && flaky[0].name}`,
      );
    }
    if (
      scenario.expectMaxAttempts &&
      flaky[0] &&
      flaky[0].attempts !== scenario.expectMaxAttempts
    ) {
      throw new Error(
        `self-test: attempts 取最大不符，预期 ${scenario.expectMaxAttempts}，实际 ${flaky[0] && flaky[0].attempts}`,
      );
    }
    if (scenario.expectTruncated && flaky[0] && flaky[0].error.length > ERROR_SNIPPET_CHARS) {
      throw new Error("self-test: 错误截断未生效");
    }
    if (flaky.length === 0) continue;
    const group = flaky.length > MAX_PER_CASE_TICKETS ? flaky : [flaky[0]];
    const title = issueTitleFor(flaky.length > MAX_PER_CASE_TICKETS ? flaky : flaky.slice(0, 1));
    if (scenario.expectUmbrella && !title.includes("汇总票")) {
      throw new Error(`self-test: 超阈值应产汇总票标题，实际：${title}`);
    }
    const body = buildBody(group, { runUrl: "https://example/run/1", sha: "abc123" });
    if (!body.includes("ui-e2e flake 自动跟踪") || !body.includes("人工项")) {
      throw new Error("self-test: 票体缺固定结构（头 / 人工项）");
    }
    if (!body.includes("https://example/run/1")) {
      throw new Error("self-test: 票体缺观测来源");
    }
    const query = searchQueryFor(group);
    if (typeof query !== "string" || !query.includes("in:title")) {
      throw new Error(`self-test: 检索查询非法：${query}`);
    }
  }
  process.stdout.write(
    "[ci-ticket] self-test OK（判定 / 归并 / 截断 / 票体结构 / 检索查询全过，未触网络）\n",
  );
}

await main();
