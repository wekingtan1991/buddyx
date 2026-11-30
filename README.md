# BuddyX

Windows 文件管理器 —— 类 Explorer，但**内存占用低、使用流畅**。目标是可持续迭代的生产级产品，不是 demo。

> 状态：⏳ 阶段 0 · 环境搭建；M(-1) 技术栈验证进行中（结果将写入 ADR-001）

## 技术栈（ADR-001，待 M(-1) 实验数据正式锁定）

Tauri 2.12.x · React 19.2 + React Compiler 1.0 · Tailwind v4 + shadcn/ui · TanStack Virtual 3 + Zustand 5 · Vite 7 · Rust（`trash` / `notify` / `windows` / `tokio`）

## 性能预算

| 指标 | 目标 |
|---|---|
| 空闲内存 | ≤100MB（硬上限 150MB） |
| 冷启动 | ≤1.5s |
| 文件夹切换 | p95 <150ms |
| 10 万项虚拟化列表滚动 | 60fps |

预算按「场景 + p95」定义，每个数字即对应票的验收线。

## 文档

- 规格：`docs/specs/`
- 架构决策记录（ADR）：`docs/adr/`
- 术语表：[GLOSSARY.md](GLOSSARY.md)

## 开发

完整开发环境说明在 M(-1) 实验通过后补充。

```bash
pnpm install
pnpm tauri dev
```

## License

待定（MIT vs GPL，见路线图开放决策清单）。
