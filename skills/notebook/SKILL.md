---
name: notebook
description: 使用原生 `nb` CLI 读写、检索、整理本地 NoteBook（`.nb`）笔记库，执行块级精准编辑、快照回滚，以及生成并实时挂载响应式交互 HTML 组件到桌面端笔记。凡涉及查看/搜索/新建/修改 NoteBook 笔记、向笔记插入公式或交互式 HTML 可视化页面、管理笔记回收站/快照/配置/导入导出时触发。
---

# NoteBook (`nb`) Agent Skill

通过与软件本体同目录的原生 `nb`（`nb.exe`）直接操作本地 SQLite `.nb` 单文件库，桌面端通过 `PRAGMA data_version` 自动热刷新，无需 MCP。

## 1. 调用约定与退出码

- **定位目标库**：默认自动读取 `nb.exe` 同级 `data/notebook.nb`（或环境变量 `NOTEBOOK_BASE_DIR` 下的 `data/notebook.nb`）；操作指定 `.nb` 文件时在子命令前传 `nb --file <db.nb> ...`（或在任意位置传 `--db <db.nb>`，`--file` 与 `--db` 不可同时使用）。
- **面向 Agent 一律加 `--json`**：输出紧凑单行 JSON，参数校验与执行错误均以结构化 JSON（`{"code","message","details"}`）写入 `stderr`。
- **退出码**：`0` 成功 · `1` 通用/IO/DB 错误 · `2` 参数校验错误 · `3` 目标不存在 · `4` 页面重名歧义（`AMBIGUOUS_PAGE`）· `5` 乐观锁版本冲突（`VERSION_CONFLICT`）· `6` 配置错误。

## 2. 轻量探路（先省 Token，再精读）

1. **看全库目录**（仅含 `id`、`name`、`path`、`full_path`）：
   ```bash
   nb tree --json
   nb ls [parent_or_group] --json
   ```
2. **FTS5 全文检索**（搜标题、正文、代码与 LaTeX 源码，默认前 20 条）：
   ```bash
   nb search "<关键词>" --limit 10 --json
   nb search "<关键词>" --page <target> --json   # 穿透折叠块的页内查找
   ```
3. **按需读取页面**（长文档先加 `--lazy` 跳过折叠子树，顶部注释直接给出 `page_id` 与 `version`）：
   ```bash
   nb page get <target> --format md --lazy
   nb page get <target> --format json --lazy
   nb block list <target> --parent-block <bk_id> --json   # 仅展开单个折叠块子项
   ```

## 3. 页面定位与重名消歧（严禁猜测）

所有 `<target>` 均支持三类标识：
1. 不可变短 ID：`pg_xxxxxxxx`（脚本与多步编辑首选，改名移动永不断链）
2. 页面标题：`微积分`
3. 层级路径：`高等数学/微积分` 或 `考研笔记/高等数学/微积分`

遇到退出码 `4`（`AMBIGUOUS_PAGE`）时，从 `details.candidates` 读取全部候选的 `id` 与 `full_path`，向用户确认或按路径选定唯一 `id` 重试，**绝不自行猜测**。

## 4. 页面管理与精准局部块编辑

### 页面 CRUD
```bash
nb page create --name "<标题>" [--parent <target>] [--group "<分组>"] [--icon "📐"] [--full-width | --standard-width] [--markdown-file body.md | --markdown "..."] --json
nb page update <target> [--name "..."] [--icon "..."] [--full-width | --standard-width] [--expected-version N] --json
nb page move <target> [--parent <target> | --root] [--group "<分组>"] --json
nb page delete <target> --json   # 软删入 30 天回收站，绝不直接硬删
```

### 块级精准修改（乐观锁 + 强制 `cli` 写前快照）
每次块写入前先读当前 `version` 并显式传 `--expected-version N`；若返回退出码 `5`（`VERSION_CONFLICT`），说明桌面端刚改过该页，必须重新读取最新块与 `version` 后再重试。每次 CLI 写入都会自动留存 `source = "cli"` 的 `zstd` 写前快照。

```bash
nb block list <page_target> --json
nb block insert <page_target> --type paragraph --after <bk_id> --text "内容" --expected-version <N> --json
nb block insert <page_target> --type heading --props-json '{"level":2}' --text "二级标题" --expected-version <N> --json
nb block insert <page_target> --type math_block --text "\\int_0^1 x^2 dx = \\frac{1}{3}" --expected-version <N> --json
nb block insert <page_target> --type code_block --props-json '{"language":"rust"}' --text "fn main() {}" --expected-version <N> --json
nb block update <block_id> --text "更新后的文本" --expected-version <N> --json
nb block delete <block_id> --expected-version <N> --json
```

常用块类型：`paragraph`、`heading`、`toggle_heading`、`toggle`、`bullet_list`、`ordered_list`、`quote`、`callout`、`divider`、`code_block`、`math_block`、`table`、`image`、`subpage_link`、`toc`、`html_embed`。
- 注意：已有子块的容器（`toggle`、`toggle_heading`、`callout`、`quote`）禁止通过 `nb block update --type` 降级为非容器块；`table` 块不支持 `--text`，须传合法 TipTap `tableRow` 的 `--content-json`、`props_json.table_data` 或通过 `nb page create --markdown` 导入。

## 5. 响应式 HTML 挂载块闭环

向笔记插入交互图表、算法演示或 Canvas/SVG 小工具时，严格遵循三步闭环：

1. **生成标准响应式模板**（零固定像素、内置亮/暗 CSS 变量与 `ResizeObserver` 桥接）：
   ```bash
   nb html template \
     --title "梯度下降演示" \
     --width-mode content_pct --width-pct 100 \
     --height-mode aspect_ratio --aspect-ratio 16:9 \
     --out widget.html --json
   ```
   高度模式按场景选：图表/Canvas 用 `aspect_ratio`（`16:9`/`4:3`/`1:1`）；仪表盘用 `viewport_pct`（`--height-pct 65`）；流式卡片/长内容用 `auto_height`。需突破正文宽度时用 `--width-mode viewport_pct --width-pct 85`。
2. **编写单文件 HTML**：
   - 严禁写死容器固定像素宽高，统一使用 `%`、`vw`/`vh`、`rem`、`clamp()`、`flex`/`grid`，兼容窗口化（`~560×360`）与最大化（`~1680×960`）。
   - 复用宿主变量 `--nb-bg`、`--nb-surface`、`--nb-text`、`--nb-muted`、`--nb-border`、`--nb-accent`，保留模板中的 `nb:theme` 与 `nb-html-embed-resize` 监听脚本。
   - 默认离线沙箱运行（禁止外网 CDN）；仅在用户明确允许时加 `--allow-network`。
3. **挂载入目标页面**（桌面端立即热刷新可见）：
   ```bash
   nb html attach <page_target> --file widget.html \
     --title "梯度下降演示" \
     --width-mode content_pct --width-pct 100 \
     --height-mode aspect_ratio --aspect-ratio 16:9 \
     [--after <bk_id>] [--expected-version <N>] --json
   ```
   > 指定非默认库时写作：`nb --file path/to/other.nb html attach <page_target> --file widget.html ...` 或在末尾加 `--db path/to/other.nb`。

## 6. 快照回滚、回收站、维护与导入导出

- **写坏一键回滚**（回滚前会自动再备份当前状态）：
  ```bash
  nb page snapshots <target> --json
  nb page rollback <target> <snapshot_id> --json
  ```
- **30 天回收站**：
  ```bash
  nb trash list --json
  nb trash restore <id_or_name> --json
  nb trash purge <id_or_name> [--kind page|group] --json   # 永久删除单个目标；--expired [--kind page|group] 清理过期项，不可与 target 同时传
  nb trash empty --json
  ```
- **隐藏高级配置与空间回收**（默认保留 `data/config.json` 原子写入）：
  ```bash
  nb config get [dot.path] --json
  nb config set advanced.snapshot_max_per_page 30 --json
  nb config reset --json
  nb vacuum --json                               # 默认保留历史快照仍引用的附件，保证快照可回滚
  nb vacuum --drop-snapshot-assets --json        # 显式放弃快照独有附件并回收空间
  ```
- **不擅自建空库**：`tree`、`ls`、`search`、`page get/update/move/delete/snapshots/rollback`、`block *`、`trash *`、`vacuum`、`html attach`、`export *` 等操作已有库/页面的命令遇到不存在的库路径会返回退出码 3，不会生成空 `.nb` 文件；仅 `group create`、`page create` 与 `import` 可按需初始化新库。
- **导出与导入**：
  ```bash
  nb export nb <dest.nb> [--root <target>] [--no-children] --json
  nb export md <dest_dir> [--root <target>] [--no-children] [--filename <name>] [--overwrite] --json
  nb export html <dest.html> [--root <target>] [--no-children] [--theme light|dark] --json
  nb import notion <zip_or_dir> [--group "<分组>"] [--parent <target>] --json
  nb import obsidian <vault_dir> [--group "<分组>"] [--parent <target>] --json
  nb import nb <other.nb> [--group "<分组>"] [--parent <target>] --json
  ```
  - `--no-children` 必须搭配非空 `--root` 使用；`nb export md` 遇到目标目录已有同名文件时默认返回 `FILE_CONFLICT` 且不改写目录，确认覆盖时显式传 `--overwrite`；单页 Markdown 导出（`--root <target> --no-children`）可用 `--filename <name>` 自定义导出文件名。
  - `nb html template --out` 与各类导出命令均禁止覆盖当前 `.nb` 数据库、其 `-wal`/`-shm`/`-journal` 伴随文件、`config.json` 或已有目录。
