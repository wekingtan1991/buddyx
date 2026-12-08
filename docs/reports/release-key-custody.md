# Updater 签名私钥托管记录（票 #199）

> 本文件只记录**位置与流程**，不得写入私钥内容、密码或任何可直接还原私钥的片段。
> 私钥丢失 = 已安装用户永远收不到更新（ADR-0004），这是不可逆风险。

## 1. 当前密钥

| 项目          | 值                                                                 |
| ------------- | ------------------------------------------------------------------ |
| 用途          | Tauri updater（minisign），只校验更新包，不是 Windows Authenticode |
| 公钥 keyId    | `9F6A1971A4229864`（`tauri.conf.json` → `plugins.updater.pubkey`） |
| 私钥生成      | 2026-12-08（本地，`tauri signer generate`）                        |
| 私钥密码      | 无（空密码）；如未来换带密码的密钥，需同时配 Secret                |
| 私钥文件形态  | `tauri signer generate` 输出的 base64 文本，单行                   |
| 本机工作副本  | `%USERPROFILE%/.tauri/buddyx.key`（不入库）                        |
| GitHub Secret | `TAURI_SIGNING_PRIVATE_KEY`，2026-12-08T04:01:35Z 设置             |

## 2. 离线备份（不可逆风险）

要求：至少两份离线副本，与仓库、GitHub 账号、本机磁盘分开存放。

- [ ] 副本 A：加密 U 盘 / 离线介质，位置与日期：`________________`
- [ ] 副本 B：密码管理器保险库 / 另一处离线介质，位置与日期：`________________`
- [ ] 备份内容包含：私钥文件 + 密码（若有）+ 本记录的公钥 keyId，分别存放
- [ ] 恢复演练：在断网机器上用备份私钥对测试文件执行 `tauri signer sign`，再用 `tauri.conf.json` 公钥验签通过（记录日期与执行人）

**2026-12-08 状态**：GitHub Secret 已设置；离线副本待用户执行并回填。本会话不代替用户做物理备份，也不把私钥写入任何可提交文件。

## 3. 恢复与轮换

1. **私钥还在、CI 丢了**：从离线副本取回私钥文件，重新 `gh secret set TAURI_SIGNING_PRIVATE_KEY < 私钥文件`；跑 `workflow_dispatch` 的 `dry-run` 验证能产出 `.sig`。
2. **私钥丢失**：无法给已装用户发可校验的更新。只能发布一个内置**新公钥**的完整安装包，让用户手动重装；旧版本不会自动升到新钥版本。此路径必须在 ADR-0004 留痕，不得静默换钥。
3. **轮换密钥**：先发一版仍用旧私钥签名、但内置新旧两把公钥的过渡包（Tauri 单 pubkey 配置下需改代码/配置），再切新私钥；没有过渡方案就不换钥。

## 4. 验证命令（不打印私钥）

```powershell
# GitHub Secret 是否存在（只显示名字与时间）
gh secret list --repo wekingtan1991/buddyx

# 用本地私钥签一个测试文件（输出只写 .sig，不回显私钥）
pnpm tauri signer sign -f "$HOME/.tauri/buddyx.key" --password= .\test.bin

# 用 conf 公钥验签
node tools/release/verify-updater-signature.mjs --artifact .\test.bin --signature .\test.bin.sig
```
