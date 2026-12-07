# BuddyX

[![CI](https://github.com/wekingtan1991/buddyx/actions/workflows/ci.yml/badge.svg)](https://github.com/wekingtan1991/buddyx/actions/workflows/ci.yml)

Windows 文件管理器 —— 类 Explorer，但**内存占用低、使用流畅**。目标是可持续迭代的生产级产品，不是 demo。

> 状态：🚧 阶段 1 · M1 已收口。M0 票 #4~#9 与 M1 票 #10~#14、#33、#44 均已落地；闸门 B 已判定进 M1（2026-11-30），2026-12-01 复核决定不恢复私测分发、继续开发。判定留痕见 [闸门 B 记录](docs/reports/闸门B-留存判定.md)，私测包说明见 [docs/private-test/README.md](docs/private-test/README.md)。

## 技术栈（[ADR-0001](docs/adr/0001-技术栈选择-tauri-react-rust.md)）

Tauri 2.13 · React 19.3 · Vite 8.4 · TypeScript 6 · Tailwind v4 + shadcn/ui · TanStack Virtual 3 + Zustand 5 · Rust 1.99+（`trash` / `notify` / `windows` / `tokio`）

## 性能预算（[ADR-0005](docs/adr/0005-性能预算-重校准.md)）

| 指标                  | 目标                                             |
| --------------------- | ------------------------------------------------ |
| 空闲内存（典型目录）  | ≤130MB（预警 120MB；10 万项核心分页口径 ≤150MB） |
| 冷启动                | ≤1.5s                                            |
| 文件夹切换            | p95 <150ms                                       |
| 10 万项虚拟化列表滚动 | 60fps                                            |

预算按「场景 + p95」定义，每个数字即对应票的验收线；硬门禁只在本地固定环境度量。

## 文档

- 规格：`docs/specs/`
- 架构决策记录（ADR）：`docs/adr/`
- IPC 契约：[docs/ipc-contract.md](docs/ipc-contract.md)
- 编码规范：[docs/coding-standards.md](docs/coding-standards.md)
- 门禁与 CI：[docs/ci-gates.md](docs/ci-gates.md)
- 术语表：[GLOSSARY.md](GLOSSARY.md)

## 开发

前置：Node 22+、pnpm 12、Rust 1.99+、VS 2022 C++ 生成工具、WebView2。

```bash
pnpm install
pnpm tauri dev      # 起桌面应用
pnpm test           # 前端测试（含 IPC 契约镜像）
pnpm test:rust      # Rust 测试（含契约快照）
pnpm lint           # ESLint + React Compiler 规则
pnpm lint:rust      # cargo fmt --check + clippy
pnpm perf:check     # 本地性能硬门禁（需先 pnpm tauri build --no-bundle）
```

完整命令与环境约定见 [AGENTS.md](AGENTS.md)。

## License

MIT
