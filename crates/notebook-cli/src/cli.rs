use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use notebook_core::{HtmlHeightMode, HtmlWidthMode};

/// Native NoteBook CLI (`nb`) — lightweight, token-efficient local workspace access for humans & AI Agents.
#[derive(Debug, Parser)]
#[command(
    name = "nb",
    version,
    about = "Native CLI for NoteBook (.nb) local-first knowledge base",
    propagate_version = true
)]
pub struct Cli {
    /// Target `.nb` database file override (defaults to `<exe_dir>/data/notebook.nb` or `$NOTEBOOK_BASE_DIR/data/notebook.nb`). Cannot be combined with `--db`.
    #[arg(long = "file", value_name = "NB_PATH")]
    pub file: Option<PathBuf>,

    /// Target `.nb` database file override (global alias usable anywhere, including with `html attach`; on `html attach`, `--file` is the HTML input path). Cannot be combined with a database `--file`.
    #[arg(long = "db", global = true, value_name = "NB_PATH")]
    pub db: Option<PathBuf>,

    /// Base directory override containing `data/notebook.nb` and `data/config.json`
    #[arg(
        long = "base-dir",
        global = true,
        env = "NOTEBOOK_BASE_DIR",
        value_name = "DIR"
    )]
    pub base_dir: Option<PathBuf>,

    /// Emit compact, stable JSON output for AI Agents and scripts
    #[arg(long = "json", global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Command,
}

impl Cli {
    /// Subcommand-level database `--file` value. `html attach --file` is an HTML input path and is deliberately excluded.
    pub fn subcommand_db_file(&self) -> Option<&PathBuf> {
        match &self.command {
            Command::Tree(args) => args.db_override.file.as_ref(),
            Command::Ls(args) => args.db_override.file.as_ref(),
            Command::Search(args) => args.db_override.file.as_ref(),
            Command::Group(cmd) => cmd.db_override.file.as_ref(),
            Command::Page(cmd) => cmd.db_override.file.as_ref(),
            Command::Block(cmd) => cmd.db_override.file.as_ref(),
            Command::Config(cmd) => cmd.db_override.file.as_ref(),
            Command::Vacuum(args) => args.db_override.file.as_ref(),
            Command::Trash(cmd) => cmd.db_override.file.as_ref(),
            Command::Export(cmd) => cmd.db_override.file.as_ref(),
            Command::Import(cmd) => cmd.db_override.file.as_ref(),
            Command::Html(_) => None,
        }
    }

    /// Reject conflicting explicit database selectors instead of silently preferring `--file`.
    pub fn validate_db_overrides(&self) -> Result<(), String> {
        let sub_file = self.subcommand_db_file();
        if self.db.is_some() && (self.file.is_some() || sub_file.is_some()) {
            return Err(
                "`--file` and `--db` select the notebook database and cannot be used together; provide only one."
                    .to_string(),
            );
        }
        Ok(())
    }

    /// Resolve the effective `--file` / `--db` override from root or subcommand flags.
    /// Callers processing user input must validate with `validate_db_overrides` first.
    pub fn resolved_db_file(&self, sub_file: Option<&PathBuf>) -> Option<PathBuf> {
        self.file
            .clone()
            .or_else(|| self.db.clone())
            .or_else(|| sub_file.cloned())
    }
}

/// Hidden subcommand-level `--file` mirror so `nb tree --file foo.nb` works alongside `nb --file foo.nb tree`
/// without colliding with `nb html attach --file <html_path>`.
#[derive(Debug, Args, Default, Clone)]
pub struct SubDbOverride {
    #[arg(long = "file", global = true, hide = true, value_name = "NB_PATH")]
    pub file: Option<PathBuf>,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Show compact workspace hierarchy (groups + pages: id, name, path)
    Tree(TreeArgs),

    /// List root pages (by group) or direct child pages under a parent page/group
    Ls(LsArgs),

    /// Full-text search across notes via SQLite FTS5 (or within a specific page)
    Search(SearchArgs),

    /// Manage groups (create, list, rename, delete)
    Group(GroupCmd),

    /// Read, create, update, move, delete pages and manage page snapshots
    Page(PageCmd),

    /// Inspect and perform precision block-level edits (with optimistic locking & pre-write snapshots)
    Block(BlockCmd),

    /// Generate responsive HTML mount templates and attach HTML widgets to pages
    Html(HtmlCmd),

    /// View, patch, or reset `data/config.json` (including hidden advanced settings)
    Config(ConfigCmd),

    /// Garbage-collect orphaned asset blobs and run SQLite VACUUM + WAL truncate
    Vacuum(VacuumArgs),

    /// Inspect, restore, permanently purge, or empty the 30-day trash
    Trash(TrashCmd),

    /// Export notebook or subtree to `.nb`, Markdown, or standalone static HTML
    Export(ExportCmd),

    /// Import notes from Notion, Obsidian, or external `.nb` files
    Import(ImportCmd),
}

// ============================================================================
// Browse & Search
// ============================================================================

#[derive(Debug, Args)]
pub struct TreeArgs {
    /// Filter output to a specific group (by id or name)
    #[arg(long)]
    pub group: Option<String>,

    #[command(flatten)]
    pub db_override: SubDbOverride,
}

#[derive(Debug, Args)]
pub struct LsArgs {
    /// Optional parent page (`id`, `name`, or `Parent/Child`) or group (`id` or `name`)
    pub parent: Option<String>,

    /// Filter root listing to a specific group (`id` or `name`)
    #[arg(long)]
    pub group: Option<String>,

    #[command(flatten)]
    pub db_override: SubDbOverride,
}

#[derive(Debug, Args)]
pub struct SearchArgs {
    /// Search query string (supports Chinese/English/LaTeX/code fragments via FTS5)
    pub query: String,

    /// Maximum number of hits to return (also caps `matches` for `--page`; `total_matches` still reports all matches)
    #[arg(long, default_value_t = 20)]
    pub limit: usize,

    /// Restrict search to a single group (`id` or `name`); with `--page`, the page must belong to this group
    #[arg(long)]
    pub group: Option<String>,

    /// Perform in-page search (penetrates collapsed blocks) on a specific page
    #[arg(long)]
    pub page: Option<String>,

    /// Case-sensitive matching (for `--page` in-page search)
    #[arg(long)]
    pub case_sensitive: bool,

    #[command(flatten)]
    pub db_override: SubDbOverride,
}

// ============================================================================
// Groups
// ============================================================================

#[derive(Debug, Args)]
pub struct GroupCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: GroupAction,
}

#[derive(Debug, Subcommand)]
pub enum GroupAction {
    /// List active groups
    List,
    /// Create a new group
    Create {
        #[arg(long)]
        name: String,
    },
    /// Rename or update a group
    Update {
        /// Group ID or exact name
        target: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        collapsed: Option<bool>,
    },
    /// Soft-delete a group into the 30-day trash
    Delete {
        /// Group ID or exact name
        target: String,
    },
}

// ============================================================================
// Pages & Snapshots
// ============================================================================

#[derive(Debug, Args)]
pub struct PageCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: PageAction,
}

#[derive(Debug, Clone, Copy, ValueEnum, PartialEq, Eq)]
pub enum PageGetFormat {
    Md,
    Json,
}

#[derive(Debug, Subcommand)]
pub enum PageAction {
    /// Read a page and its blocks (`id`, `name`, or `Parent/Child` path)
    Get {
        /// Page identifier (`id`, `name`, `Parent/Child`, or `Group/Parent/Child`)
        target: String,

        /// Output format (`md` compact Markdown or `json` full block tree)
        #[arg(long, value_enum, default_value_t = PageGetFormat::Md)]
        format: PageGetFormat,

        /// Lazy-load: skip children of collapsed toggle blocks while reporting `child_count`
        #[arg(long)]
        lazy: bool,

        /// Include raw HTML source inline when rendering `html_embed` blocks in `--format md`
        #[arg(long)]
        include_html: bool,
    },

    /// Create a new page, optionally populated from Markdown text or a Markdown file
    Create {
        /// Page title (`name`)
        #[arg(long)]
        name: String,

        /// Optional parent page (`id`, `name`, or path)
        #[arg(long)]
        parent: Option<String>,

        /// Optional target group (`id` or `name`; auto-created if a new name is given)
        #[arg(long)]
        group: Option<String>,

        /// Optional emoji or short icon string
        #[arg(long)]
        icon: Option<String>,

        /// Enable full-width reading layout (defaults to `appearance.default_full_width` in config)
        #[arg(long, conflicts_with = "standard_width")]
        full_width: bool,

        /// Force standard reading width regardless of config default
        #[arg(long, conflicts_with = "full_width")]
        standard_width: bool,

        /// Initial page body from a Markdown file (local attachments must resolve inside this file's parent directory)
        #[arg(long, conflicts_with = "markdown")]
        markdown_file: Option<PathBuf>,

        /// Initial page body as inline Markdown text
        #[arg(long, conflicts_with = "markdown_file")]
        markdown: Option<String>,
    },

    /// Update page metadata (name, icon, width mode)
    Update {
        /// Page identifier (`id`, `name`, or path)
        target: String,

        #[arg(long)]
        name: Option<String>,

        #[arg(long, conflicts_with = "clear_icon")]
        icon: Option<String>,

        /// Clear existing page icon
        #[arg(long, conflicts_with = "icon")]
        clear_icon: bool,

        #[arg(long, conflicts_with = "standard_width")]
        full_width: bool,

        #[arg(long, conflicts_with = "full_width")]
        standard_width: bool,

        /// Optional optimistic lock check on current page version
        #[arg(long)]
        expected_version: Option<i64>,
    },

    /// Move a page under another parent page, to root, or into another group
    Move {
        /// Page identifier (`id`, `name`, or path)
        target: String,

        /// New parent page (`id`, `name`, or path)
        #[arg(long, conflicts_with = "root")]
        parent: Option<String>,

        /// Promote page to root level of its target group
        #[arg(long, conflicts_with = "parent")]
        root: bool,

        /// Target group (`id` or `name`)
        #[arg(long)]
        group: Option<String>,
    },

    /// Soft-delete a page (and its descendant pages) into the 30-day trash
    Delete {
        /// Page identifier (`id`, `name`, or path)
        target: String,
    },

    /// List historical zstd-compressed snapshots of a page (up to 20 rolling entries)
    Snapshots {
        /// Page identifier (`id`, `name`, or path)
        target: String,
    },

    /// Roll back a page to a historical snapshot (automatically archives current state first)
    Rollback {
        /// Page identifier (`id`, `name`, or path)
        target: String,

        /// Snapshot ID (e.g. `sn_...`)
        snapshot_id: String,
    },
}

// ============================================================================
// Blocks
// ============================================================================

#[derive(Debug, Args)]
pub struct BlockCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: BlockAction,
}

#[derive(Debug, Subcommand)]
pub enum BlockAction {
    /// List blocks of a page (optionally lazy-loaded or scoped to a single parent block)
    List {
        /// Page identifier (`id`, `name`, or path)
        page_target: String,

        /// Skip children of collapsed blocks
        #[arg(long)]
        lazy: bool,

        /// Only list direct children of this parent block ID
        #[arg(long)]
        parent_block: Option<String>,
    },

    /// Insert a new block with optimistic locking and mandatory pre-write CLI snapshot
    Insert {
        /// Page identifier (`id`, `name`, or path)
        page_target: String,

        /// Block type (paragraph, heading, toggle_heading, toggle, bullet_list, ordered_list, quote, callout, divider, code_block, math_block, table, image, subpage_link, toc, html_embed)
        #[arg(long = "type")]
        block_type: String,

        /// Optional parent block ID (for nesting inside toggle / toggle_heading / callout)
        #[arg(long)]
        parent_block: Option<String>,

        /// Insert immediately after this sibling block ID
        #[arg(long)]
        after: Option<String>,

        /// Plain text convenience input (automatically wrapped into content_json / latex prop)
        #[arg(long)]
        text: Option<String>,

        /// Raw JSON object string for block `props_json`
        #[arg(long)]
        props_json: Option<String>,

        /// Raw JSON value string for block `content_json`
        #[arg(long)]
        content_json: Option<String>,

        /// Expected page `version` for optimistic concurrency control
        #[arg(long)]
        expected_version: Option<i64>,

        /// Optional note stored on the pre-write CLI snapshot
        #[arg(long)]
        note: Option<String>,
    },

    /// Update an existing block by ID with optimistic locking and mandatory pre-write CLI snapshot
    Update {
        /// Target block ID (e.g. `bk_...`)
        block_id: String,

        /// Optional new block type
        #[arg(long = "type")]
        block_type: Option<String>,

        /// Replace plain text content (auto-mapped to content_json or math_block latex prop)
        #[arg(long)]
        text: Option<String>,

        /// Replace `props_json` with a JSON object string
        #[arg(long)]
        props_json: Option<String>,

        /// Replace `content_json` with a JSON value string
        #[arg(long)]
        content_json: Option<String>,

        /// Expected page `version` for optimistic concurrency control
        #[arg(long)]
        expected_version: Option<i64>,

        /// Optional note stored on the pre-write CLI snapshot
        #[arg(long)]
        note: Option<String>,
    },

    /// Delete a block (and its child blocks) with optimistic locking and pre-write CLI snapshot
    Delete {
        /// Target block ID (e.g. `bk_...`)
        block_id: String,

        /// Expected page `version` for optimistic concurrency control
        #[arg(long)]
        expected_version: Option<i64>,

        /// Optional note stored on the pre-write CLI snapshot
        #[arg(long)]
        note: Option<String>,
    },
}

// ============================================================================
// HTML Mount Templates & Attachment
// ============================================================================

#[derive(Debug, Clone, Copy, ValueEnum, PartialEq, Eq)]
pub enum WidthModeArg {
    #[value(name = "content_pct", alias = "content")]
    ContentPct,
    #[value(name = "viewport_pct", alias = "viewport")]
    ViewportPct,
}

impl From<WidthModeArg> for HtmlWidthMode {
    fn from(value: WidthModeArg) -> Self {
        match value {
            WidthModeArg::ContentPct => HtmlWidthMode::ContentPct,
            WidthModeArg::ViewportPct => HtmlWidthMode::ViewportPct,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum, PartialEq, Eq)]
pub enum HeightModeArg {
    #[value(name = "aspect_ratio")]
    AspectRatio,
    #[value(name = "viewport_pct")]
    ViewportPct,
    #[value(name = "auto_height")]
    AutoHeight,
}

impl From<HeightModeArg> for HtmlHeightMode {
    fn from(value: HeightModeArg) -> Self {
        match value {
            HeightModeArg::AspectRatio => HtmlHeightMode::AspectRatio,
            HeightModeArg::ViewportPct => HtmlHeightMode::ViewportPct,
            HeightModeArg::AutoHeight => HtmlHeightMode::AutoHeight,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum, PartialEq, Eq)]
pub enum ThemeArg {
    Light,
    Dark,
    Auto,
}

impl ThemeArg {
    pub fn as_str(self) -> &'static str {
        match self {
            ThemeArg::Light => "light",
            ThemeArg::Dark => "dark",
            ThemeArg::Auto => "auto",
        }
    }
}

#[derive(Debug, Args)]
pub struct HtmlCmd {
    #[command(subcommand)]
    pub action: HtmlAction,
}

#[derive(Debug, Subcommand)]
pub enum HtmlAction {
    /// Generate a zero-fixed-pixel responsive HTML mount template with host CSS variables
    Template {
        /// Widget title
        #[arg(long)]
        title: Option<String>,

        /// Width scope mode (`content_pct` or `viewport_pct`)
        #[arg(long, value_enum)]
        width_mode: Option<WidthModeArg>,

        /// Relative width percentage (20..=100, default 100)
        #[arg(long)]
        width_pct: Option<u8>,

        /// Height sizing mode (`aspect_ratio`, `viewport_pct`, or `auto_height`)
        #[arg(long, value_enum)]
        height_mode: Option<HeightModeArg>,

        /// Aspect ratio string for `aspect_ratio` mode (e.g. `16:9`, `4:3`, `1:1`)
        #[arg(long)]
        aspect_ratio: Option<String>,

        /// Visible viewport height percentage for `viewport_pct` mode (20..=100, default 65)
        #[arg(long = "height-pct", alias = "viewport-height-pct")]
        height_pct: Option<u8>,

        /// Initial theme hint (`light`, `dark`, or `auto`)
        #[arg(long, value_enum)]
        theme: Option<ThemeArg>,

        /// Allow external CDN network requests in template metadata
        #[arg(long)]
        allow_network: bool,

        /// Write generated HTML template directly to this file path
        #[arg(long)]
        out: Option<PathBuf>,
    },

    /// Attach a standalone HTML file into a page as a sandboxed `html_embed` block
    Attach {
        /// Page identifier (`id`, `name`, or path)
        page_target: String,

        /// Path to the standalone HTML file to embed
        #[arg(long = "file", alias = "html-file", value_name = "HTML_PATH")]
        html_file: PathBuf,

        /// Optional display title for the HTML widget (defaults to filename stem)
        #[arg(long)]
        title: Option<String>,

        /// Width scope mode (`content_pct` or `viewport_pct`)
        #[arg(long, value_enum)]
        width_mode: Option<WidthModeArg>,

        /// Relative width percentage (20..=100)
        #[arg(long)]
        width_pct: Option<u8>,

        /// Height sizing mode (`aspect_ratio`, `viewport_pct`, or `auto_height`)
        #[arg(long, value_enum)]
        height_mode: Option<HeightModeArg>,

        /// Aspect ratio string for `aspect_ratio` mode (e.g. `16:9`, `4:3`, `1:1`)
        #[arg(long)]
        aspect_ratio: Option<String>,

        /// Visible viewport height percentage for `viewport_pct` mode (20..=100)
        #[arg(long = "height-pct", alias = "viewport-height-pct")]
        height_pct: Option<u8>,

        /// Allow external CDN/network access inside the sandboxed iframe
        #[arg(long)]
        allow_network: bool,

        /// Optional parent block ID (nest inside toggle / callout)
        #[arg(long)]
        parent_block: Option<String>,

        /// Insert immediately after this sibling block ID
        #[arg(long)]
        after: Option<String>,

        /// Expected page `version` for optimistic concurrency control
        #[arg(long)]
        expected_version: Option<i64>,
    },
}

// ============================================================================
// Maintenance: Config, Vacuum, Trash
// ============================================================================

#[derive(Debug, Args)]
pub struct ConfigCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: ConfigAction,
}

#[derive(Debug, Subcommand)]
pub enum ConfigAction {
    /// Get full config JSON or a single field by dot-path (e.g. `advanced.snapshot_max_per_page`)
    Get {
        /// Optional dot-path (e.g. `appearance.theme`, `advanced.cli_prewrite_snapshot`)
        dot_path: Option<String>,
    },
    /// Patch a config field by dot-path using a JSON value (e.g. `20`, `false`, `"dark"`)
    Set {
        /// Dot-path key
        dot_path: String,
        /// JSON value (or plain string for string fields)
        json_val: String,
    },
    /// Reset `data/config.json` to factory defaults
    Reset,
}

#[derive(Debug, Args)]
pub struct VacuumArgs {
    /// Keep orphan assets still referenced inside historical page snapshots (default; retained for compatibility)
    #[arg(long, conflicts_with = "drop_snapshot_assets")]
    pub keep_snapshot_assets: bool,

    /// Explicitly allow deleting assets referenced only by historical page snapshots (breaks old snapshot images)
    #[arg(long, conflicts_with = "keep_snapshot_assets")]
    pub drop_snapshot_assets: bool,

    /// Protect newly uploaded orphan assets younger than this many seconds (default 0)
    #[arg(long, default_value_t = 0)]
    pub min_age_secs: u64,

    #[command(flatten)]
    pub db_override: SubDbOverride,
}

#[derive(Debug, Args)]
pub struct TrashCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: TrashAction,
}

#[derive(Debug, Clone, Copy, ValueEnum, PartialEq, Eq)]
pub enum TrashKindArg {
    Page,
    Group,
}

#[derive(Debug, Subcommand)]
pub enum TrashAction {
    /// List soft-deleted items currently in the 30-day trash
    List,

    /// Restore a soft-deleted page or group from trash
    Restore {
        /// Trashed page/group ID or name
        target: String,

        /// Explicitly specify kind when ambiguous (`page` or `group`)
        #[arg(long, value_enum)]
        kind: Option<TrashKindArg>,
    },

    /// Permanently purge a specific trashed item, or purge all expired items with `--expired` (never combine both)
    Purge {
        /// Trashed page/group ID or name (cannot be combined with `--expired`)
        target: Option<String>,

        /// Explicitly specify kind (`page` or `group`)
        #[arg(long, value_enum)]
        kind: Option<TrashKindArg>,

        /// Purge all items that exceeded the configured retention window
        #[arg(long)]
        expired: bool,
    },

    /// Permanently empty the entire trash and optionally run orphan asset GC + VACUUM
    Empty {
        /// Skip orphan asset GC and VACUUM after emptying trash
        #[arg(long)]
        no_gc: bool,
    },
}

// ============================================================================
// Import / Export (M4 Bridge)
// ============================================================================

#[derive(Debug, Args)]
pub struct ExportCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: ExportAction,
}

#[derive(Debug, Subcommand)]
pub enum ExportAction {
    /// Export full notebook, a page subtree, or a single page as a clean `.nb` file (`VACUUM INTO`)
    Nb {
        /// Destination `.nb` file path
        dest: PathBuf,

        /// Optional root page (`id`, `name`, or path) to export only its subtree or single page
        #[arg(long)]
        root: Option<String>,

        /// Exclude child pages when `--root` is specified (export only that single page)
        #[arg(long, requires = "root")]
        no_children: bool,
    },

    /// Export full notebook, a page subtree, or a single page to standard Markdown + `assets/` directory
    Md {
        /// Destination directory path
        dest: PathBuf,

        /// Optional root page (`id`, `name`, or path)
        #[arg(long)]
        root: Option<String>,

        /// Exclude child pages when `--root` is specified (export only that single page)
        #[arg(long, requires = "root")]
        no_children: bool,

        /// Allow overwriting existing files inside `dest` when path conflicts occur
        #[arg(long)]
        overwrite: bool,

        /// Custom output filename (with or without `.md`) for single-page export (`--root ... --no-children`)
        #[arg(long, requires = "no_children")]
        filename: Option<String>,
    },

    /// Export a page, subtree, or notebook to a standalone offline HTML file
    Html {
        /// Destination `.html` file path
        dest: PathBuf,

        /// Optional root page (`id`, `name`, or path)
        #[arg(long)]
        root: Option<String>,

        /// Exclude child pages when `--root` is specified (export only that single page)
        #[arg(long, requires = "root")]
        no_children: bool,

        /// Initial HTML theme (`light` or `dark`)
        #[arg(long, value_enum)]
        theme: Option<ThemeArg>,

        /// Optional custom HTML document title
        #[arg(long)]
        title: Option<String>,
    },
}

#[derive(Debug, Args)]
pub struct ImportCmd {
    #[command(flatten)]
    pub db_override: SubDbOverride,

    #[command(subcommand)]
    pub action: ImportAction,
}

#[derive(Debug, Subcommand)]
pub enum ImportAction {
    /// Import a Notion export ZIP archive or extracted directory
    Notion {
        /// Path to Notion `.zip` archive or directory
        source: PathBuf,

        /// Target group (`id` or `name`)
        #[arg(long)]
        group: Option<String>,

        /// Optional target parent page (`id`, `name`, or path)
        #[arg(long)]
        parent: Option<String>,
    },

    /// Import an Obsidian Vault directory
    Obsidian {
        /// Path to Obsidian Vault directory
        source: PathBuf,

        /// Target group (`id` or `name`)
        #[arg(long)]
        group: Option<String>,

        /// Optional target parent page (`id`, `name`, or path)
        #[arg(long)]
        parent: Option<String>,
    },

    /// Merge an external `.nb` notebook file into this notebook
    Nb {
        /// Path to external `.nb` file
        source: PathBuf,

        /// Target group (`id` or `name`)
        #[arg(long)]
        group: Option<String>,

        /// Optional target parent page (`id`, `name`, or path)
        #[arg(long)]
        parent: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn verify_cli_command_graph_has_no_conflicts() {
        Cli::command().debug_assert();
    }

    #[test]
    fn verify_global_file_and_html_attach_file_coexist() {
        let parsed = Cli::try_parse_from([
            "nb",
            "--file",
            "workspace.nb",
            "--json",
            "html",
            "attach",
            "pg_abc",
            "--file",
            "widget.html",
            "--width-mode",
            "viewport_pct",
            "--width-pct",
            "85",
            "--height-mode",
            "auto_height",
        ])
        .expect("should parse root --file alongside html attach --file");

        assert_eq!(parsed.file, Some(PathBuf::from("workspace.nb")));
        assert!(parsed.json);
        match parsed.command {
            Command::Html(HtmlCmd {
                action: HtmlAction::Attach { html_file, .. },
            }) => assert_eq!(html_file, PathBuf::from("widget.html")),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn verify_subcommand_trailing_file_override_works() {
        let parsed = Cli::try_parse_from(["nb", "tree", "--file", "other.nb", "--json"])
            .expect("should parse trailing --file on tree");
        match &parsed.command {
            Command::Tree(args) => {
                assert_eq!(
                    parsed.resolved_db_file(args.db_override.file.as_ref()),
                    Some(PathBuf::from("other.nb"))
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }
}
