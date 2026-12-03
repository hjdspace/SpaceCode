# SpaceCode

## Product Purpose
SpaceCode 是一款面向开发者的桌面 AI 编程助手（Electron + Vue 3），集成 Claude Code / OpenAI 等引擎，提供聊天、多会话、Super Agent、个人助手团队（Teammates）、工具与浏览器控制等能力。界面以中文为主（zh-CN / en-US 双语）。

## Users
开发者与技术团队用户，日常在 Windows/macOS 桌面端长时间使用，熟悉 Linear / VS Code / Raycast 一类的工具审美；核心诉求是效率、可控与信息密度。

## Brand & Tone
克制、专业、工程师审美。不追求营销页的视觉冲击，追求"工具消失在任务里"的可靠感。文案简洁直接，中文为主，避免营销腔。

## Register
product

## Anti-references
- 紫色渐变、玻璃拟态、发光卡片等 AI 味装饰
- 过度圆角的玩具感 UI、无关动效
- 信息层级混乱的表单堆砌

## Strategic Principles
- 熟悉即亲和：沿用桌面工具的成熟模式（侧栏导航、表单分区、chip 标签）
- 三栏布局核心：Sidebar → ChatPanel → InfoPanel；设置页为二级全屏视图
- 主题跟随：所有控件必须同时适配 light / dark / anthropic-dark 主题
- i18n 优先：新增文案必须同时补 zh-CN 与 en-US
