---
name: SpaceCode
description: 面向开发者的桌面 AI 编程助手，克制精确的工程师工具审美
colors:
  mist-slate-canvas: "#f8f9fb"
  mist-slate-surface: "#f2f3f7"
  panel-white: "#ffffff"
  ink-primary: "#18191f"
  ink-secondary: "#44475a"
  deep-muted-teal: "#0d9488"
  indigo-secondary: "#6366f1"
  violet-tertiary: "#7c3aed"
  cream-canvas: "#faf9f5"
  coral-ember: "#cc785c"
  cream-teal: "#5db8a6"
  charcoal-canvas: "#0d0d0d"
  clean-blue: "#3b82f6"
  success: "#059669"
  warning: "#d97706"
  error: "#dc2626"
typography:
  page-title:
    fontFamily: "Inter, 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Inter, 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Inter, 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: "Inter, 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
  code:
    fontFamily: "'JetBrains Mono', 'SF Mono', 'Fira Code', Consolas, 'Noto Sans SC', monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.7
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  full: "9999px"
spacing:
  sm: "8px"
  md: "16px"
  lg: "24px"
components:
  button-primary:
    backgroundColor: "{colors.deep-muted-teal}"
    textColor: "{colors.panel-white}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
  button-primary-hover:
    backgroundColor: "#14b8a6"
    textColor: "{colors.panel-white}"
  button-secondary:
    backgroundColor: "{colors.mist-slate-surface}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.sm}"
  form-input:
    backgroundColor: "{colors.panel-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.sm}"
    padding: "11px 14px"
  settings-card:
    backgroundColor: "{colors.panel-white}"
    rounded: "{rounded.lg}"
    padding: "24px"
  mention-chip:
    backgroundColor: "{colors.mist-slate-surface}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
  status-badge:
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.full}"
    padding: "4px 10px"
---

# Design System: SpaceCode

## 1. Overview

**Creative North Star: "The Quiet Instrument"**

SpaceCode 的视觉系统是一台安静的仪器：刻度精确，读数清晰，从不抢戏。它的全部存在感来自「工具消失在任务里」的可靠感，来自桌面工具的成熟范式（侧栏导航、表单分区、chip 标签）。信息密度是默认值而非妥协；每一个像素的留白都是刻度，不是装饰。

系统的骨架是 App Shell：一块与侧边栏同色的画布（`--shell-canvas`），中央聊天区是一张浮起的圆角面板（`--shell-panel` + `--shell-panel-shadow`），三栏布局（Sidebar → ChatPanel → InfoPanel）由可拖拽分隔条控制。深度靠这块浮起面板与 hairline 边框表达，不靠层层阴影。所有控件必须同时适配四套主题：light（雾灰石板 + teal）、anthropic（奶油 + coral）、anthropic-dark（暖炭 + coral）、dark（纯黑 + blue）。

这套系统明确拒绝：紫色渐变、玻璃拟态、发光卡片等 AI 味装饰；过度圆角的玩具感 UI、无关动效；信息层级混乱的表单堆砌（PRODUCT.md 反面清单，见第 6 节）。

**Key Characteristics:**
- 单一无衬线家族（Inter + Noto Sans SC），代码用 JetBrains Mono，长文阅读用 Source Serif 4
- 11–20px 的十一档字号阶梯，全局乘以 `--font-scale`（用户可调字号）
- hairline 边框体系（4%–15% 透明度四档），卡片静止是平面，hover 才浮起
- 150–250ms 的 ease-out 过渡，动效只表达状态变化
- 四主题齐备是硬约束：任何新颜色令牌必须四套主题各发射一份

## 2. Colors

四套主题共享同一套语义令牌名（`--bg-primary` / `--text-primary` / `--accent-primary` / `--border-*`），组件只引用语义名，永远不引用主题字面值。色彩策略是 Restrained：中性色承担 90% 以上的表面，主色只出现在主操作、当前选中态与状态指示上。

### Primary
- **Deep Muted Teal** (#0d9488, `--accent-primary` light): light 主题的主色。冷静、克制的深青，用于主按钮、选中态、链接、焦点环。hover 提亮至 #14b8a6
- **Coral Ember** (#cc785c, `--accent-primary` anthropic): anthropic 双主题的主色，官方珊瑚橙。在奶油底上 hover 压深至 #a9583e，在暗底上提亮至 #dd8a6e
- **Clean Blue** (#3b82f6, `--accent-primary` dark): dark 主题的主色，纯净现代蓝，也是 light 主题的 `--info`

### Secondary
- **Indigo Secondary** (#6366f1, `--accent-secondary`): 次强调色，仅用于次级强调与渐变边框等少量场景，hover 提亮至 #818cf8
- **Cream Teal** (#5db8a6, `--accent-secondary` anthropic): anthropic 主题的品牌 teal，与 coral 搭配

### Tertiary
- **Violet Tertiary** (#7c3aed, `--accent-tertiary`): 三级强调。待办引用 chip 固定使用 violet 色相（`--todo-hue-violet`），与 mention/command chip 区分
- **Amber** (#d97706 warning 一族，anthropic 为 #e8a55a): 三级暖色强调

### Neutral
- **Mist Slate Canvas** (#f8f9fb, `--bg-primary` light): 冷调雾灰画布，light 主题的基础表面。其上叠三档：#f2f3f7 / #e7e9ef / #ffffff（浮起面板）
- **Ink Primary** (#18191f, `--text-primary` light): 近黑墨色文字，配 #44475a / #4f5269 / #9da1b8 三档弱化
- **Cream Canvas** (#faf9f5, `--bg-primary` anthropic): 官方奶油画布，配 #f1ece4 / #e8e0d2 暖灰层次
- **Charcoal Canvas** (#0d0d0d, `--bg-primary` dark): 纯黑画布，面板提亮至 #161616
- **Hairline 边框** (rgba(24,25,31, 0.05–0.15) 四档, `--border-subtle` → `--border-strong`): 全部边框走这套低透明度体系，永远不用实色线

### Named Rules
**The Four-Theme Rule.** 任何新颜色令牌必须在 light / anthropic / anthropic-dark / dark 四套主题里各发射一份（`src/styles/_tokens.scss` 是唯一发射点）。只在部分主题里存在的颜色视为 bug。暗底上的色相必须提亮到 4.5:1 对比度。

**The Rare Copper Line Rule.** 主色是仪器上的铜绿刻线，不是油漆。任何单屏表面主色占比 ≤10%；主色只用于主操作、当前选中、焦点环与状态指示，永远不用于装饰。

**The Semantic-Name-Only Rule.** 组件样式只允许引用 `--bg-*` / `--text-*` / `--accent-*` / `--border-*` 语义令牌名。在组件层写主题字面 hex 值（如 `#0d9488`）视为破坏四主题适配。

## 3. Typography

**Display Font:** Inter（with Noto Sans SC, Segoe UI, system-ui 回退；`--font-display` 与 `--font-body` 同族）
**Body Font:** Inter + Noto Sans SC（`--font-body`）
**Label/Mono Font:** JetBrains Mono（with SF Mono, Fira Code, Consolas 回退；`--font-mono`）；长文阅读用 Source Serif 4（`--font-serif`）

**Character:** 单一无衬线家族承担全部 UI 文字，工程师工具的克制；中文由 Noto Sans SC 补齐，代码与命令一律 JetBrains Mono。字号差靠 500/600 字重与 11–20px 阶梯表达，不做大小对比的戏剧化。

### Hierarchy
- **Page Title** (700, 28px, -0.02em, 1.3): 设置页等二级全屏视图的页标题（`s-page-title`）
- **Title** (600, 16–20px, `--text-lg` ~ `--text-xl`, 1.25): 卡片/分区标题（`--leading-tight`），17px 用于 `s-section-title`
- **Body** (400, 14px, `--text-base`, 1.45): 正文与默认 UI 文字。聊天正文走 `--leading-chat` 1.55，长文走 `--leading-prose` 1.7
- **Label** (500–600, 11–12px, `--text-2xs` ~ `--text-sm`): 表单标签、chip 文字、辅助说明。状态徽章用 11px + 600 + uppercase + 0.5px 字距
- **Code** (400, 12.5px, `--text-sm-plus`, 1.7): 代码块与行内 code，一律 `--font-mono`

### Named Rules
**The Bare-Pixel Ban.** 聊天区组件禁止写裸 px 字号。一律引用 `--text-*` 阶梯令牌，让 `--font-scale`（设置页字号缩放，14px = 1）全局生效。写 `font-size: 13px` 视为剥夺用户字号设置权。

**The Scale-First Rule.** 新增文字层级先在 11 / 11.5 / 12 / 12.5 / 13 / 14 / 15 / 16 / 18 / 20px 十一档里找现成档位，找不到才扩展阶梯本身。

## 4. Elevation

静即平面，浮起才有影。系统只有一处结构性阴影：App Shell 中央聊天面板浮在画布上（`--shell-panel-shadow`：一层 1px 接触影 + 一层大范围弥散影）。卡片、列表、表单静止时是平面，靠 hairline 边框（`--border-subtle`）划界；阴影只在响应状态时出现，hover 浮起 1–2px 并获得 shadow-md，弹层（tooltip、下拉、模态）获得 shadow-lg 或以上。玻璃拟态（`glass-surface` 的 backdrop-filter blur 20px）仅保留给已有的工具条浮层，不再扩张到新组件。

### Shadow Vocabulary
- **shell-panel** (`--shell-panel-shadow`: `0 1px 3px rgba(24,25,31,.05), 0 10px 28px rgba(24,25,31,.04)`): 唯一的结构性阴影，App Shell 浮起面板
- **sm** (`0 1px 2px rgba(24,25,31,.06)`): 静止卡片的最小存在感，多数静止卡片不用
- **md** (`0 4px 12px rgba(24,25,31,.08)`): hover 态卡片、设置卡 hover
- **lg** (`0 8px 24px rgba(24,25,31,.11)`): 下拉、popover、tooltip
- **xl** (`0 16px 48px rgba(24,25,31,.14)`): 模态对话框
- **glow** (`0 0 15px var(--accent-primary-glow)`): 焦点光晕，只用于输入框 focus

### Named Rules
**The Flat-At-Rest Rule.** 静止是平面。阴影是对状态的响应（hover、浮层、模态），不是对层级的装饰。给静止列表项或卡片加静态阴影是错的，划界用 `--border-subtle`。

**The Hairline Rule.** 边框透明度四档（0.05 / 0.07 / 0.09 / 0.15），永远低透明度、永远跟随主题墨色。实色边框线只在代码块等特殊表面出现，禁止用主色描静止边框。

**The Cheap-Drag Rule.** 面板拖拽期间 `body.panel-resizing` 全局禁用 backdrop-filter、transition、animation。新写复合层特效必须考虑这条逃生通道不被堵死。

## 5. Components

组件的共同气质是「精确可靠」：hairline 边框、6–8px 小圆角、hover 轻浮 1–2px，从不花哨。所有可交互组件全局继承 `focus-visible: 2px solid var(--accent-primary) + 2px offset` 焦点环（`global.scss`），无例外。

### Buttons
- **Shape:** 小圆角（6–8px, `--radius-sm` / `--radius-md`）；紧凑动作钮 `--radius-sm`
- **Primary:** `--accent-primary` 底 + 白字，padding 约 `8px 16px`，字重 500–600；hover 换 `--accent-primary-hover`，不做阴影/位移
- **Secondary/Ghost:** `--bg-secondary` 底 + `--surface-border` hairline 边 + `--text-primary`；或纯 ghost（透明底，hover 出 `--surface-glass-hover`）
- **Focus:** 全局焦点环（2px 主色 outline + 2px offset），统一由 `global.scss` 提供
- **Disabled:** 降透明度并去指针，禁止低饱和变色替代

### Chips
composer 内联 chip 是签名组件：mention / command / todo / image 四种，全部 4px 小圆角（`--radius-xs`）、`2px 8px` 内边距、mono 字体（mention/command）、hover 显露右上角 13px 圆形删除钮（默认隐藏，避免噪音）
- **Mention chip:** `--bg-secondary` 底 + hairline 边，中性
- **Command chip:** 主色系（`color-mix` 10% 底 + 35% 边 + 主色字），与用户文字区分；skill 类走 teal 淡底
- **Todo chip:** violet 色相（`color-mix` 12% 底 + 32% 边 + violet 字），三处（输入框、用户气泡、助手正文）共用同一 mixin
- **分组 chip:** 8 个 `--todo-hue-*` 色相，底色一律 `color-mix` 派生，禁止手写底色 hex

### Cards / Containers
- **Corner Style:** 12px（`--radius-lg`），设置卡
- **Background:** `--bg-elevated`（light 为 #ffffff），画布上的浮起层
- **Shadow Strategy:** 静止平面 + hairline 边（`--border-subtle`），hover 才得 shadow-md（见 Elevation）
- **Internal Padding:** 24px（`s-card`）；嵌套卡片永远禁止

### Inputs / Fields
- **Style:** `--bg-elevated` 底 + 1.5px `--border-default` 边 + 6px 圆角（`s-form-input`），padding `11px 14px`
- **Focus:** 边框换主色 + 3px `--accent-primary-glow` 光晕；焦点环全局兜底
- **Placeholder:** `--text-muted`；hint 文字 12.5px `--text-muted`
- **Select:** 原生控件必须声明 `color-scheme` 并给 option/optgroup 显式主题色（Chromium 弹层不继承祖先主题，Windows 必现）

### Navigation
侧栏导航走图标 + 文字的紧凑列表，选中态用 `--accent-primary` 着色图标与文字，不用大面积底色；hover 用 `--bg-hover` 中性底。tab 条滚动用 `scrollbar-hidden`（只滚不画）。

### Skeleton / Loading
加载用 shimmer 骨架屏（`--surface-glass` 底 + 200% 宽渐变扫过，1.5s 循环），禁止在内容中央放 spinner。stagger 延迟类（50ms 步进）仅用于一次性入场。

### Signature: Code Block & Diff
代码块是产品核心表面：`--code-bg` 底 + hairline 边 + 8px 圆角 + JetBrains Mono 12.5px + `--leading-prose` 1.7 行高；语法高亮走 `--code-*` 令牌（每主题一套），git diff 视图走 `--gdc-*` 令牌（添加绿/删除红 + gutter 分色）。行内 code 是 `--surface-glass` 底 + hairline 边 + 4px 圆角。

## 6. Do's and Don'ts

### Do:
- **Do** 新颜色令牌在四套主题里各发射一份，发射点只有 `src/styles/_tokens.scss`
- **Do** 组件样式只引用语义令牌名（`--bg-*` / `--accent-*`），字号只引用 `--text-*` 阶梯
- **Do** 每个可交互组件保留全局 2px 主色 focus-visible 焦点环
- **Do** 新的 `overflow: auto/scroll` 容器紧跟 `@include scrollbar-*` 共享 mixin（内容区默认 `scrollbar-overlay`，tab 条用 `scrollbar-hidden`）
- **Do** 新增 `<select>` 复用 `global.scss` 的 color-scheme + option 主题色规则；新增暗色主题时同步补 `[data-theme='<name>'] select { color-scheme: dark; }`
- **Do** 所有新文案同时补 zh-CN 与 en-US 两个 locale（`src/i18n/locales/`）
- **Do** 动效时长压在 150–250ms（fast/normal 两档），只表达状态变化

### Don't:
- **Don't** 紫色渐变、玻璃拟态、发光卡片等 AI 味装饰（PRODUCT.md 反面清单原文）
- **Don't** 过度圆角的玩具感 UI、无关动效（PRODUCT.md 反面清单原文）
- **Don't** 信息层级混乱的表单堆砌（PRODUCT.md 反面清单原文）
- **Don't** 在组件层写主题字面 hex 值或裸 px 字号，绕开令牌体系
- **Don't** 给静止元素加静态阴影；边界一律 hairline 边框表达
- **Don't** 手写 `::-webkit-scrollbar` 或 `scrollbar-width: none`，一律复用共享 mixin
- **Don't** 嵌套卡片；卡片是场景的容器，不是内容的容器
- **Don't** 主色大面积铺底；主色是刻线不是油漆（The Rare Copper Line Rule）
- **Don't** 给动效加 bounce/elastic 曲线；用户在任务里，不在表演里
