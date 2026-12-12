# 项目管理方式（BuddyX）

> 本文档定义 BuddyX 的项目管理方式。单一真相源只有三处：**本文档（方法）+ AGENTS.md（入口）+ Projects 表（状态）**。
> 任何把执行序写进 issue 正文/评论"修订"的做法，都违反原则 1，属架构事故。

## 一、三条原则

### 原则 1：顺序是状态，不是文档

执行顺序只存在于 **Projects 表的 `Rank` 字段**（靠拖拽），**禁止**写成散文式"执行序"或"修订 X"。

- 为什么：写进散文的顺序，每次变化都会产生一个互相矛盾的副本（本项目曾从"修订七"改到"修订十二"，正文与评论双轨，漏排 7 张票）。
- 判据：如果"下一票是什么"的答案不是一个 URL（Projects Queue 视图），就是违规。

### 原则 2：范围是冻结的，不是漂移的

**Milestone 开工时锁定票集**；新票默认进下一个 Milestone 或 Backlog，不插当前范围（除非显式 swap 出一张等量票）。

- 为什么：范围漂移会让进度分母永远涨，"做完"数学上不可达。
- 判据：Milestone 的 `open_issues` 只减不增；新增想法的第一反应是"开票进下个 Milestone"，不是"塞进当前"。

### 原则 3：规格是长期的，不是历史文献

决策沉淀进 `docs/adr/` 与 `docs/specs/`；**票面只留"做什么 + 验收口径"**，不承载决策、不承载执行序。

- 为什么：票面三个月后会变成历史文献，而 ADR 寿命以年计。
- 判据：票面正文里出现"执行序/排期/修订"字样，说明该信息放错了层。

## 二、三层分离

| 层                       | 载体                        | 寿命  | 改动频率 | 谁维护              |
| ------------------------ | --------------------------- | ----- | -------- | ------------------- |
| **规格层**（做什么）     | `docs/adr/` + `docs/specs/` | 年    | 几乎不改 | 拍板后由 agent 沉淀 |
| **阶段层**（做哪批）     | **Milestone**               | 周/月 | 收口时   | 用户拍板            |
| **执行层**（现在做哪个） | **Projects 表 `Rank`**      | 天    | 随时拖   | agent 按 Queue 取票 |

## 三、工具与字段

### Projects v2 表（执行序唯一真相源）

字段 6 个，别再加：

| 字段          | 类型                                         | 用途                   |
| ------------- | -------------------------------------------- | ---------------------- |
| `Phase`       | single-select（= Milestone）                 | 阶段过滤               |
| `Priority`    | P0–P3                                        | 优先级（沿用现有惯例） |
| `Rank`        | number（拖拽排序）                           | **唯一执行顺序**       |
| `Status`      | Todo / In Progress / Blocked / Review / Done | 看板列                 |
| `Area`        | fs / ui / ipc / ci / docs                    | 防同一文件改两遍       |
| `Agent-ready` | checkbox                                     | 派工闸门               |

视图 3 个：

- **Queue**：`Status=Todo` 按 `Rank` 升序 —— 这就是执行序。
- **Board**：按 `Status`，主线 WIP ≤ 1、支线 ≤ 2。
- **Roadmap**：按 `Phase`（Milestone）看阶段。

### Milestone（阶段层）

- 开工时冻结票集，`open_issues` 只减不增。
- 每个 Milestone 有**完成定义（DoD）**，例如："四道门禁全绿 + 出安装包 + 核心路径真机走查无 P0/P1"。
- 一个 Milestone 做完即 close，是一个可宣布的"阶段性进展"。

### Issue（票）

- 只做拆解层级（子票），不承担排期。
- 跨票依赖走 `blocked-by` 硬边（不用散文"等 XX 做完"）。
- 母票降级为"索引"，不再写执行序；子票超 ~15 张就拆成 Milestone。

## 四、节奏

**每周一次「收口 + groom」，约 15 分钟**，只动 Board 与 Milestone，**一个字的 issue 正文都不改**：

1. 看 Board：拖 `Rank`、改 `Status`（Todo → In Progress → Blocked → Review → Done）。
2. 冻结 Milestone 里有票做完 → `close completed`。
3. 有票明确不做 → `close not-planned`（加 `post-v1` 标签留痕）。
4. 新冒出来的想法 → 开票进**下一个 Milestone / Backlog**，不碰当前。

groom 会上"一个字的正文都不改"是关键——顺序和状态是可变状态，改 Board 就行；正文是规格，不该天天动。

## 五、收口动作定义

| 动作                | 语义       | 何时用                           |
| ------------------- | ---------- | -------------------------------- |
| `close completed`   | 做完了     | 交付且验收过                     |
| `close not-planned` | 明确不做   | 过时 / 被别的票承接 / 不再有价值 |
| 降级 Milestone      | 先冻着     | 有价值但不在本轮范围             |
| 加 label 挂账       | 记一笔不关 | 留痕，后续按 label 过滤捡回      |

## 六、红线（与 AGENTS.md 硬红线一致）

1. 顺序只存在于 Projects `Rank`，禁散文执行序（原则 1）。
2. Milestone 范围冻结，新票进下个 Milestone（原则 2）。
3. 规格进 ADR/specs，票面不承载决策与执行序（原则 3）。

---

**关联文件**：`AGENTS.md`（agent 入口）、`docs/adr/`（决策）、`docs/specs/`（规格）、GitHub Projects 表 `BuddyX Roadmap`（执行序）。
