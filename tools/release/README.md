# 发布链工具（票 #199）

`.github/workflows/release.yml` 调用的本地可执行工具。设计口径见 ADR-0004 与 `docs/ci-gates.md` §8。

| 文件                           | 作用                                                                   |
| ------------------------------ | ---------------------------------------------------------------------- |
| `check-version.mjs`            | tag `vX.Y.Z` 与 `package.json` / `Cargo.toml` / `tauri.conf.json` 一致 |
| `verify-updater-signature.mjs` | 用 `tauri.conf.json` 公钥验 `.sig`（minisign / Ed25519 + BLAKE2b）     |
| `verify-release-artifacts.ps1` | 发布产物硬校验 + `SHA256SUMS.txt` / `release-artifacts.json`           |
| `verify-release-binary.ps1`    | 无 vite 环境下启动 release 二进制，用 UIA 判定不是错误页 / 空白页      |
| `make-latest-json.mjs`         | 生成 `latest.json`，并逐字回读 notes / signature                       |
| `compare-latest-json.mjs`      | 本地 `latest.json` vs GitHub `releases/latest` feed                    |
| `compare-notes.mjs`            | git-cliff notes vs Release body（仅忽略行尾空行）                      |

## 退出码

- `verify-release-artifacts.ps1` / `verify-release-binary.ps1`：`0` 通过 / `1` 产物或页面红 / `2` 测不出结论（锁屏、1420 被占、窗口不出现）/ `3` 夹具不可用。
- 其余 Node 脚本：`0` 通过 / `1` 失败。

## 本地自测（秒级，不启应用）

```powershell
./tools/release/verify-release-artifacts.ps1 -SelfTest
./tools/release/verify-release-binary.ps1 -SelfTest
```

`verify-release-binary.ps1` 默认要求 1420 端口空闲；本机开着 `pnpm dev` 时可用 `-AllowBusyDevPort` 做诊断——它会把 `localhost` 用 Chromium host-resolver 指到不可达地址，仍有 devUrl 依赖的产物会直接红。**CI 不传这个开关**，发布门禁仍要求干净环境。

## 安全

- 本目录的脚本不读取、不打印私钥；签名由 `pnpm tauri build` / `tauri signer sign` 完成，私钥只经环境变量或文件路径传入。
- `latest.json` 的 `signature` 必须是 `.sig` 文件内容；`tools/release/make-latest-json.mjs` 会拒绝路径 / URL 形态。
