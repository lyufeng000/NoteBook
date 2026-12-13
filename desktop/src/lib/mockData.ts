import type { Block, Group, Page, PageSnapshot, TrashItem } from './types'

const now = Date.now()

export const INITIAL_MOCK_GROUPS: Group[] = [
  {
    id: 'grp_study',
    name: '核心笔记',
    sort_order: 1000,
    collapsed: false,
    created_at: now - 86400_000 * 14,
    updated_at: now - 3600_000,
  },
  {
    id: 'grp_eng',
    name: '工程与架构',
    sort_order: 2000,
    collapsed: false,
    created_at: now - 86400_000 * 10,
    updated_at: now - 7200_000,
  },
]

export const INITIAL_MOCK_PAGES: Page[] = [
  {
    id: 'pg_welcome01',
    name: '高等数学 · 多元微积分与级数总览',
    group_id: 'grp_study',
    parent_id: null,
    sort_order: 1000,
    icon: '∫',
    pinned: true,
    full_width: false,
    version: 3,
    deleted_at: null,
    created_at: now - 86400_000 * 7,
    updated_at: now - 1200_000,
  },
  {
    id: 'pg_linalg02',
    name: '线性代数 · 矩阵分解与相似对角化',
    group_id: 'grp_study',
    parent_id: 'pg_welcome01',
    sort_order: 1000,
    icon: 'λ',
    pinned: false,
    full_width: false,
    version: 1,
    deleted_at: null,
    created_at: now - 86400_000 * 5,
    updated_at: now - 5400_000,
  },
  {
    id: 'pg_html0003',
    name: '交互式可视化 · 自定义 HTML 挂载演示',
    group_id: 'grp_eng',
    parent_id: null,
    sort_order: 1000,
    icon: '◈',
    pinned: true,
    full_width: true,
    version: 2,
    deleted_at: null,
    created_at: now - 86400_000 * 3,
    updated_at: now - 600_000,
  },
  {
    id: 'pg_arch0004',
    name: 'NoteBook 本地架构与快捷键速查',
    group_id: 'grp_eng',
    parent_id: null,
    sort_order: 2000,
    icon: '⌘',
    pinned: false,
    full_width: false,
    version: 1,
    deleted_at: null,
    created_at: now - 86400_000 * 2,
    updated_at: now - 300_000,
  },
]

export const INITIAL_MOCK_BLOCKS: Record<string, Block[]> = {
  pg_welcome01: [
    {
      id: 'blk_w1',
      page_id: 'pg_welcome01',
      parent_block_id: null,
      type: 'callout',
      sort_order: 1000,
      props: { icon: '✦', bg_color: 'blue' },
      content: [
        {
          type: 'text',
          text: '纯本地单文件存储 · 零等待启动。按下 ',
        },
        { type: 'text', text: 'Ctrl+K', marks: [{ type: 'code' }] },
        { type: 'text', text: ' 全局搜索，' },
        { type: 'text', text: 'Ctrl+F', marks: [{ type: 'code' }] },
        { type: 'text', text: ' 可穿透折叠块检索页内全部内容。' },
      ],
      plain_text: '纯本地单文件存储 · 零等待启动。按下 Ctrl+K 全局搜索，Ctrl+F 可穿透折叠块检索页内全部内容。',
      updated_at: now - 1200_000,
    },
    {
      id: 'blk_w2',
      page_id: 'pg_welcome01',
      parent_block_id: null,
      type: 'toggle_heading',
      sort_order: 2000,
      props: { level: 1, toggleable: true, collapsed: false },
      content: [{ type: 'text', text: '一、泰勒展开与无穷级数收敛判别' }],
      plain_text: '一、泰勒展开与无穷级数收敛判别',
      updated_at: now - 1200_000,
      children: [
        {
          id: 'blk_w2_1',
          page_id: 'pg_welcome01',
          parent_block_id: 'blk_w2',
          type: 'paragraph',
          sort_order: 1000,
          props: {},
          content: [
            { type: 'text', text: '若函数在 ' },
            { type: 'inlineMath', attrs: { latex: 'x_0' } },
            { type: 'text', text: ' 邻域内具有直到 ' },
            { type: 'inlineMath', attrs: { latex: 'n+1' } },
            { type: 'text', text: ' 阶连续导数，则带拉格朗日余项的泰勒公式为：' },
          ],
          plain_text: '若函数在 x_0 邻域内具有直到 n+1 阶连续导数，则带拉格朗日余项的泰勒公式为：',
          updated_at: now - 1200_000,
        },
        {
          id: 'blk_w2_2',
          page_id: 'pg_welcome01',
          parent_block_id: 'blk_w2',
          type: 'math_block',
          sort_order: 2000,
          props: {
            latex:
              'f(x) = \\sum_{k=0}^{n} \\frac{f^{(k)}(x_0)}{k!}(x - x_0)^k + \\frac{f^{(n+1)}(\\xi)}{(n+1)!}(x - x_0)^{n+1}',
          },
          content: [],
          plain_text:
            'f(x) = \\sum_{k=0}^{n} \\frac{f^{(k)}(x_0)}{k!}(x - x_0)^k + \\frac{f^{(n+1)}(\\xi)}{(n+1)!}(x - x_0)^{n+1}',
          updated_at: now - 1200_000,
        },
        {
          id: 'blk_w2_3',
          page_id: 'pg_welcome01',
          parent_block_id: 'blk_w2',
          type: 'toggle_heading',
          sort_order: 3000,
          props: { level: 2, toggleable: true, collapsed: true, has_children: true },
          content: [{ type: 'text', text: '易错折叠例题：交错级数条件收敛与绝对收敛' }],
          plain_text: '易错折叠例题：交错级数条件收敛与绝对收敛',
          updated_at: now - 1200_000,
          children_count: 2,
          children: [
            {
              id: 'blk_w2_3_1',
              page_id: 'pg_welcome01',
              parent_block_id: 'blk_w2_3',
              type: 'quote',
              sort_order: 1000,
              props: { bg_color: 'yellow' },
              content: [
                {
                  type: 'text',
                  text: '莱布尼茨判别法隐藏要点：不仅要验证一般项趋近于 0，更要严格验证单调递减！可用 Ctrl+F 搜索「莱布尼茨」测试穿透折叠块自动展开。',
                },
              ],
              plain_text:
                '莱布尼茨判别法隐藏要点：不仅要验证一般项趋近于 0，更要严格验证单调递减！可用 Ctrl+F 搜索「莱布尼茨」测试穿透折叠块自动展开。',
              updated_at: now - 1200_000,
            },
            {
              id: 'blk_w2_3_2',
              page_id: 'pg_welcome01',
              parent_block_id: 'blk_w2_3',
              type: 'math_block',
              sort_order: 2000,
              props: {
                latex: '\\sum_{n=1}^{\\infty} \\frac{(-1)^{n-1}}{n^p} \\quad (0 < p \\le 1 \\text{ 条件收敛})',
              },
              content: [],
              plain_text: '\\sum_{n=1}^{\\infty} \\frac{(-1)^{n-1}}{n^p} (0 < p <= 1 条件收敛)',
              updated_at: now - 1200_000,
            },
          ],
        },
      ],
    },
    {
      id: 'blk_w3',
      page_id: 'pg_welcome01',
      parent_block_id: null,
      type: 'heading',
      sort_order: 3000,
      props: { level: 2 },
      content: [{ type: 'text', text: '二、多元微分雅可比矩阵与极值判定' }],
      plain_text: '二、多元微分雅可比矩阵与极值判定',
      updated_at: now - 1200_000,
    },
    {
      id: 'blk_w4',
      page_id: 'pg_welcome01',
      parent_block_id: null,
      type: 'math_block',
      sort_order: 4000,
      props: {
        latex:
          'H(f) = \\begin{bmatrix} \\frac{\\partial^2 f}{\\partial x^2} & \\frac{\\partial^2 f}{\\partial x \\partial y} \\\\[6pt] \\frac{\\partial^2 f}{\\partial y \\partial x} & \\frac{\\partial^2 f}{\\partial y^2} \\end{bmatrix}, \\quad \\Delta = AC - B^2',
      },
      content: [],
      plain_text: 'H(f) = Hessian Matrix, Delta = AC - B^2',
      updated_at: now - 1200_000,
    },
    {
      id: 'blk_w5',
      page_id: 'pg_welcome01',
      parent_block_id: null,
      type: 'subpage_link',
      sort_order: 5000,
      props: {
        target_page_id: 'pg_linalg02',
        target_page_name: '线性代数 · 矩阵分解与相似对角化',
      },
      content: [],
      plain_text: '线性代数 · 矩阵分解与相似对角化',
      updated_at: now - 1200_000,
    },
  ],
  pg_linalg02: [
    {
      id: 'blk_l1',
      page_id: 'pg_linalg02',
      parent_block_id: null,
      type: 'heading',
      sort_order: 1000,
      props: { level: 1 },
      content: [{ type: 'text', text: '特征值与实对称矩阵正交对角化' }],
      plain_text: '特征值与实对称矩阵正交对角化',
      updated_at: now - 5400_000,
    },
    {
      id: 'blk_l2',
      page_id: 'pg_linalg02',
      parent_block_id: null,
      type: 'math_block',
      sort_order: 2000,
      props: {
        latex: 'A = Q \\Lambda Q^T, \\quad Q^T Q = I',
      },
      content: [],
      plain_text: 'A = Q Lambda Q^T, Q^T Q = I',
      updated_at: now - 5400_000,
    },
  ],
  pg_html0003: [
    {
      id: 'blk_h1',
      page_id: 'pg_html0003',
      parent_block_id: null,
      type: 'heading',
      sort_order: 1000,
      props: { level: 1 },
      content: [{ type: 'text', text: '自定义范围 HTML 响应式沙箱挂载' }],
      plain_text: '自定义范围 HTML 响应式沙箱挂载',
      updated_at: now - 600_000,
    },
    {
      id: 'blk_h2',
      page_id: 'pg_html0003',
      parent_block_id: null,
      type: 'html_embed',
      sort_order: 2000,
      props: {
        html_embed: {
          title: '正弦波相位实时演示',
          width_mode: 'content_pct',
          width_pct: 100,
          height_mode: 'aspect_ratio',
          aspect_ratio: '16:9',
          view_mode: 'preview',
          html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; font-family: system-ui, sans-serif; background: var(--nb-surface, #f8fafc); color: var(--nb-text, #0f172a); display: flex; flex-direction: column; }
  header { padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--nb-border, rgba(148,163,184,.25)); font-size: 13px; }
  canvas { flex: 1; width: 100%; display: block; }
</style>
</head>
<body>
  <header>
    <strong>y = A · sin(ωx + φ)</strong>
    <label>频率 ω <input id="freq" type="range" min="1" max="8" step="0.2" value="3" /></label>
  </header>
  <canvas id="c"></canvas>
  <script>
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d');
    const slider = document.getElementById('freq');
    let phase = 0;
    function resize() {
      const r = canvas.getBoundingClientRect();
      canvas.width = r.width * devicePixelRatio;
      canvas.height = r.height * devicePixelRatio;
    }
    window.addEventListener('resize', resize);
    resize();
    function draw() {
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 2.5 * devicePixelRatio;
      ctx.beginPath();
      const freq = Number(slider.value);
      for (let x = 0; x <= w; x += 2) {
        const t = (x / w) * Math.PI * 2 * freq + phase;
        const y = h / 2 + Math.sin(t) * h * 0.32;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      phase += 0.03;
      requestAnimationFrame(draw);
    }
    draw();
  </script>
</body>
</html>`,
        },
      },
      content: [],
      plain_text: '正弦波相位实时演示 HTML Embed',
      updated_at: now - 600_000,
    },
  ],
  pg_arch0004: [
    {
      id: 'blk_a1',
      page_id: 'pg_arch0004',
      parent_block_id: null,
      type: 'heading',
      sort_order: 1000,
      props: { level: 1 },
      content: [{ type: 'text', text: 'NoteBook 纯本地存储与 CLI 协同' }],
      plain_text: 'NoteBook 纯本地存储与 CLI 协同',
      updated_at: now - 300_000,
    },
    {
      id: 'blk_a2',
      page_id: 'pg_arch0004',
      parent_block_id: null,
      type: 'code_block',
      sort_order: 2000,
      props: { language: 'bash', show_line_numbers: true },
      content: [
        {
          type: 'text',
          text: '# Agent / CLI 直接读写同目录 data/notebook.nb\nnb tree\nnb search "泰勒"\nnb html template --width 100% --aspect 16:9',
        },
      ],
      plain_text: 'nb tree nb search 泰勒 nb html template',
      updated_at: now - 300_000,
    },
  ],
}

export const INITIAL_MOCK_SNAPSHOTS: Record<string, PageSnapshot[]> = {
  pg_welcome01: [
    {
      id: 'snap_001',
      page_id: 'pg_welcome01',
      source: 'cli',
      note: 'nb cli 写前自动留档（更新泰勒公式余项）',
      created_at: now - 1800_000,
      block_count: 6,
    },
    {
      id: 'snap_002',
      page_id: 'pg_welcome01',
      source: 'manual',
      note: '手动编辑节流快照',
      created_at: now - 7200_000,
      block_count: 5,
    },
  ],
}

export const INITIAL_MOCK_TRASH: TrashItem[] = [
  {
    kind: 'page',
    id: 'pg_deleted_demo',
    name: '临时草稿 · 线性空间基底推导',
    group_id: 'grp_study',
    parent_id: null,
    deleted_at: now - 86400_000 * 2,
    expires_at: now + 86400_000 * 28,
  },
]

export const MOCK_SYSTEM_FONTS: string[] = [
  'system-ui',
  'Microsoft YaHei UI',
  'PingFang SC',
  'Noto Sans SC',
  'Source Han Sans SC',
  'LXGW WenKai',
  'Inter',
  'Segoe UI',
  'Georgia',
  'Noto Serif SC',
  'JetBrains Mono',
  'Cascadia Code',
  'Fira Code',
  'Consolas',
]
