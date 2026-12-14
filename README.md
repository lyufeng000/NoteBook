<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/source/notebook-horizontal-color-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/source/notebook-horizontal-color.svg" />
    <img alt="NoteBook" src="assets/brand/source/notebook-horizontal-color.svg" height="44" />
  </picture>
</h1>

一款开源、轻量、纯本地的个人桌面块级笔记软件，基于 **Rust + Tauri 2 + React 19 + TipTap (ProseMirror)** 构建。

它保留并打磨了流畅的结构化块级写作体验，彻底消除云端同步阻塞，将全部笔记数据与 WebView2 缓存收口于程序同级目录（零 `AppData` 污染），并通过原生 **`nb` CLI + 按需 Agent Skill** 与 AI Agent 高效协作。

---

## 核心特性

- **单文件便携 · 零 C 盘残留**：全部笔记与附件存储在单个 SQLite `STRICT` 主库 `data/notebook.nb`，配置落在 `data/config.json`，WebView2 缓存显式重定向至同级 `cache/webview/`，退出自动 `wal_checkpoint(TRUNCATE)`，整个安装目录可直接拷走备份。
- **纯 DOM 正文 + Liquid Glass 浮层分层**：左侧无限层级页面树、中间正文与右侧自动目录大纲采用原生语义 HTML + 纯 CSS，确保 100KB+ 长公式页秒开流畅；仅外围弹窗、搜索框、斜杠菜单与工具条使用 Liquid Glass UI（支持设置一键降级与减弱动效）。
- **长文档与公式写作体验**：
  - `H1`–`H4` 标题与**可折叠标题**（多层嵌套 + DB/DOM 双重懒渲染 + 一键全部展开/折叠）；
  - 行内 `$...$` 与块级 `$$...$$` **LaTeX 公式**（KaTeX 温和标红容错、独立缩放比例、表格单元格原生支持公式与富文本）；
  - **自定义平滑光标（Smooth Caret）**、Markdown 快捷输入、`/` 斜杠菜单、智能富粘贴、底色引用块、Callout、代码块高亮与图片 SHA-256 去重入库。
- **自定义范围响应式 HTML 挂载块**：沙箱隔离 `iframe`（不暴露宿主权限），默认拒绝固定像素，支持宽度百分比与 3 种响应式高度模式（`aspect_ratio` / `viewport_pct` / `auto_height`）、亮/暗主题 CSS 变量实时联动、一键生成响应式模板以及「预览 / 分屏 / 源码」切换。
- **双模式检索与防误删护栏**：`Ctrl+K` 全局模糊检索（SQLite `FTS5`）、`Ctrl+F` 穿透折叠块的页内查找；每页滚动保留 20 条 `zstd` 压缩快照（CLI 写前强制留档、手动编辑 10 分钟节流、可逆回滚）、30 天软删除回收站与孤立附件 GC + `VACUUM`。
- **生态导入导出**：支持 **Notion（ZIP / 目录）**、**Obsidian Vault**、外部 **`.nb`** 安全重映射合并导入；支持 **`.nb` 整库 / 子树单文件导出（`VACUUM INTO`）**、**标准 Markdown + `assets/` 目录导出**与 **100% 离线可直开的单文件静态 HTML 导出**。

---

## 下载、安装与自动更新

前往 [GitHub Releases](https://github.com/lyufeng000/NoteBook/releases/latest) 下载最新的 Windows 安装包（`NoteBook_<version>_x64-setup.exe`），以及按需单独取用的 `nb-windows-x64.exe` 与 `SKILL.md`。

> **安装路径建议**：安装向导会引导选择普通用户可写目录（例如 `D:\Apps\NoteBook`，避免装入只读的 `C:\Program Files\`），以便程序本体、数据与缓存始终保持同目录便携。

安装后的自包含目录布局：

```text
<安装目录>/
├── notebook-desktop.exe      # 桌面端主程序（单实例锁）
├── nb.exe                    # 原生命令行工具（与桌面端共用同一核心库）
├── skills/
│   └── notebook/SKILL.md     # AI Agent 按需加载技能文档
├── data/
│   ├── notebook.nb           # 唯一主笔记单文件（SQLite STRICT + WAL）
│   └── config.json           # 外观、编辑器、快捷键与隐藏高级参数
└── cache/
    └── webview/              # WebView2 用户数据与缓存（不写 AppData）
```

### 自动更新渠道

- 桌面端内置 Tauri 2 自动更新（Ed25519 签名校验），更新清单指向：
  `https://github.com/lyufeng000/NoteBook/releases/latest/download/latest.json`
- 启动后会非阻塞静默检查新版本；也可以在「设置 → 快捷键与重置 → 版本与更新」中手动检查与一键更新。升级覆盖安装会保留 `data/notebook.nb` 与 `data/config.json`，并同步更新同级 `nb.exe`。

---

## 原生 `nb` CLI 与 AI Agent Skill

无需常驻 MCP Server，平时零 Token 占用。将安装目录下的 `skills/notebook/SKILL.md` 提供给支持 Skill 的 AI Agent，即可按需精准读写笔记、挂载交互式 HTML 组件，并通过 SQLite `PRAGMA data_version` 触发桌面端实时热刷新。

常用命令示例（面向 Agent 建议始终附加 `--json`）：

```powershell
# 1. 轻量探路（省 Token）与全文检索
nb tree --json
nb search "拉格朗日" --limit 10 --json

# 2. 按短 ID、页面名或层级路径读取页面（重名时返回结构化候选列表，绝不猜测）
nb page get "高等数学/微积分" --format md --lazy

# 3. 带乐观锁版本号的精准块编辑（自动写入 source=cli 写前快照）
nb block insert pg_k9x2m4q1 --type math_block --text "\int_0^1 x^2\,dx = \frac{1}{3}" --expected-version 3 --json

# 4. 响应式 HTML 挂载闭环（桌面端实时可见）
nb html template --title "梯度下降演示" --width-mode content_pct --width-pct 100 --height-mode aspect_ratio --aspect-ratio 16:9 --out widget.html --json
nb html attach pg_k9x2m4q1 --file widget.html --title "梯度下降演示" --height-mode aspect_ratio --aspect-ratio 16:9 --json

# 5. 快照回滚、空间整理与导入导出
nb page snapshots pg_k9x2m4q1 --json
nb page rollback pg_k9x2m4q1 sn_xxxxxxxx --json
nb vacuum --json  # 清理孤立附件并压缩空间；默认保留历史快照仍引用的附件
nb export html ./out/calculus.html --root "高等数学" --json
nb import obsidian ./my-vault --json
```

完整命令、退出码约定与最佳实践请参阅 [skills/notebook/SKILL.md](skills/notebook/SKILL.md)。

---

## 仓库结构

```text
NoteBook/
├── Cargo.toml                # Rust Workspace 根配置
├── crates/
│   ├── notebook-core/        # 纯 Rust 核心引擎（SQLite/FTS5/快照/回收站/导入导出/HTML 模板）
│   └── notebook-cli/         # 原生 `nb` 命令行工具
├── desktop/
│   ├── src/                  # React 19 + Tailwind CSS v4 + TipTap + Liquid Glass UI
│   └── src-tauri/            # Tauri 2 桌面宿主（便携路径/单实例/自定义协议/热刷新/自动更新）
├── skills/notebook/SKILL.md  # Agent 按需技能规范
└── scripts/release-local.ps1 # 本机一键签名构建、生成 latest.json 与手动发版脚本
```

---

## 本地开发与构建

### 环境要求（Windows）

- **Rust**（stable，`x86_64-pc-windows-msvc` + Visual Studio Build Tools C++ 工具链）
- **Node.js 22+** 与 **pnpm**
- **Tauri CLI v2**（`@tauri-apps/cli`）

### 常用开发命令

```powershell
# 安装前端依赖并构建前端产物
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop run build

# 运行全工作区 Clippy 与单元测试（notebook-core / notebook-cli / notebook-desktop）
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 启动桌面端开发模式（开发数据隔离落在 ./.dev-runtime/）
Set-Location desktop
pnpm run dev          # 或使用 tauri dev 启动完整桌面窗口
```

### 本机签名构建与手动发版

本项目关闭了 GitHub Actions 云端构建，统一通过本机脚本 [`scripts/release-local.ps1`](scripts/release-local.ps1) 完成签名构建与手动发版（自动加载 Visual Studio BuildTools `vcvars64.bat` 并复用本机 `sccache` / Cargo 缓存，同时保持应用内自动更新清单 `latest.json` 无缝可用）：

- **私钥位置**：默认读取 `$env:TAURI_SIGNING_PRIVATE_KEY`，未设置时自动读取本机 `%USERPROFILE%\.tauri\notebook.key`（也可通过 `-SigningKeyPath` 指定；私钥仅保存在本机，严禁提交至仓库）。
- **产物汇总目录**：每次构建后会自动校验 Ed25519 签名 KeyID 与 `desktop/src-tauri/tauri.conf.json` 公钥一致，生成无 BOM UTF-8 的 `latest.json`，并将全部 5 项发布资产汇总至 `target/release/release-bundle/v<version>/`：
  - `NoteBook_<version>_x64-setup.exe`
  - `NoteBook_<version>_x64-setup.exe.sig`
  - `latest.json`
  - `nb-windows-x64.exe`
  - `SKILL.md`

```powershell
# 1. 仅本机签名构建（完整跑前端 typecheck + build 与 Rust 工作区测试）
powershell -ExecutionPolicy Bypass -File scripts/release-local.ps1 -BuildOnly

# 2. 仅本机极速签名构建（跳过测试）
powershell -ExecutionPolicy Bypass -File scripts/release-local.ps1 -BuildOnly -SkipTests

# 3. 升级版本号并本机签名构建（自动同步 6 处版本声明并刷新 Cargo.lock，提交推送 main 后再执行 -Publish）
powershell -ExecutionPolicy Bypass -File scripts/release-local.ps1 -Version 0.1.2 -BuildOnly

# 4. 正式手动发版：本机签名构建、创建/推送 tag 并通过 gh CLI 发布全部 5 项资产至 GitHub Releases
powershell -ExecutionPolicy Bypass -File scripts/release-local.ps1 -Publish -Notes "本次更新说明"
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
