<p align="center">
  <img src="docs/images/logo.svg" width="96" height="96" alt="dsh-agent-takeover logo" />
</p>

<h1 align="center">跨端接力 · dsh-agent-takeover</h1>

<p align="center">
  <strong>面向 DeepSeek Harness (DSH) 的零依赖原生跨端会话接力插件</strong>
</p>

<p align="center">
  <code>v0.2.1</code> · <code>Node.js &gt;= 22.19.0</code> · <code>零第三方运行时依赖</code> · <code>MIT License</code>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="docs/context-engineering.md">上下文工程设计</a> ·
  <a href="docs/privacy.md">隐私与数据流</a>
</p>

当你在 **Codex、Claude Code、Gemini CLI、Antigravity** 等工具中遇到 `429` 限流、上下文爆满或需要切换模型时，一键将原始百万级 Token 会话日志压缩为高信噪比、可回溯的「交接胶囊（Handoff Capsule）」，结合本地实时 Git 状态与项目规范，直接在 DSH 中无损继续工作。

## 界面预览

> 以下示例截图均使用脱敏演示数据生成。插件原生支持 **Claude（暖象牙陶烬橙）** 与 **DeepSeek（纯净科技蓝）** 双品牌主题实时切换，以及 **列表 / 双列卡片** 双视图。

### Claude 风格 · 列表视图与 KPI 概览
![Claude 风格列表视图](docs/images/claude-list.png)

### DeepSeek 风格 · 双列卡片视图
![DeepSeek 风格双列卡片视图](docs/images/deepseek-grid.png)

### 确认接力抽屉 · 核心任务、下一步与里程碑回查
![确认接力抽屉](docs/images/confirm-drawer.png)

### 接力回执 · 状态、工具/回查与卡住提醒
![接力回执与卡住提醒](docs/images/receipt-history-demo.png)

## 30 秒上手

1. 在 Codex / Claude Code / Gemini CLI / Antigravity 中正常推进任务；遇到 429、上下文快满或想换模型时停下。
2. 在 DSH 左侧栏打开「跨端接力」，选择会话，核对目标、下一步与补充要求。
3. 点击「确认并开始接力」，插件创建或复用 DSH 会话并派发交接胶囊。
4. 打开「接力历史」查看回执：首轮结束、工具运行中、疑似卡住或出错；点「打开 DSH 会话」查看详情或继续处理。

## 核心特性

- **零第三方运行时依赖**：纯 Node.js 原生模块实现，无需安装外部依赖或构建步骤，支持 `--ignore-scripts` 安全安装。
- **多端会话自动发现与增量缓存**：内置解析 **Codex、Claude Code、Gemini CLI、Antigravity**，并通过 `~/.dsh/agent-takeover-adapters.json` 扩展任意自定义 Agent（如 ZCode / WorkBuddy）；基于 `mtime + size` 持久化磁盘缓存，二次扫描毫秒级响应。
- **高压缩比且关键信息不丢（两阶段上下文工程）**：
  - **Stage 1 本地规则引擎（默认、免费、零外发）**：保留首尾及中段关键约束、`update_plan` / `TodoWrite` / `task.md` 最新计划、实时 `git status` / `git diff`、`AGENTS.md` / `CLAUDE.md` 项目规范、原会话 Skill 识别、`.dsh/takeover-lessons.md` 经验卡，并自动拆解 Codex 命令行的 JSON 报错外壳。
  - **Stage 2 可选模型精炼**：支持调用 DSH 宿主模型或自选 OpenAI 兼容接口（含本机 Ollama），外发前强制规则脱敏并展示外发字段预览，经用户确认后才发送。
- **按需无损回查（`takeover_recall`）**：原日志始终保持只读。用户可在抽屉内按关键词或里程碑阶段分页检索原文并「补进文档」，接力后的 DSH Agent 也可在卡壳或报错时主动调用 `takeover_recall` 查证原始上下文。
- **单条 / 多条合并与增量接力**：支持跨会话合并交接，且记录每次确认入队的检查点；源会话后续产生新对话时，可一键「仅发送新增内容」追加到原 DSH 会话。
- **接力回执与卡住提醒**：派发后持续监听目标 DSH 会话的 `session/event`，在「接力历史」里显示 已入队 / 执行中 / 首轮结束 / 出错 / 已中止 / 疑似卡住；同时记录首步与首工具耗时、工具调用次数、`takeover_recall` 回查次数、token 用量与脱敏后的最近回复摘要。默认 120s 未开始或 300s 无新进展会提示「疑似卡住」（有工具正在运行时不误报）；可用 `DSH_TAKEOVER_FIRST_STEP_TIMEOUT_MS` / `DSH_TAKEOVER_IDLE_TIMEOUT_MS` 调整。回执持久化在 `~/.dsh/takeover-receipts.json`，不会把「首轮结束」说成任务完成。
- **Claude / DeepSeek 双主题 UI**：内置顶部 4 宫格 KPI 概览、工作区快捷胶囊、分段排序、列表/双列卡片视图切换与抽屉平滑交互。

## 功能实现原理

插件采用 **三层解耦架构**（扫描索引层 → 上下文工程层 → 宿主集成层）：

```text
本地 Agent 日志 (Codex / Claude Code / Gemini / Antigravity / 自定义)
        │  [src/parsers.js + src/adapters.js]
        │  • 流式容错解析 JSONL / JSON / Markdown
        │  • mtime + size 增量索引缓存 (~/.dsh/agent-takeover-cache.json)
        ▼
结构化会话模型 (Turns · Plan · Quota/Error 信号 · Skills · 偏移定位)
        │  [src/capsule.js + src/context.js + src/privacy.js]
        │  • 真相层级 (Truth Hierarchy)：实时 Git 文件 > 确认计划 > 历史摘要
        │  • 规则脱敏：拦截 API Key / 邮箱 / 敏感凭证
        │  • 报错清洗：拆解 Codex JSON 命令包壳，提取真实报错行
        │  • 档位预算：compact (~1k) / standard (~2.4k) / deep (~5.2k tok)
        ▼
确认接力 UI & DSH 宿主桥接
        │  [ui/* + src/server.js + src/index.js + client/index.cjs]
        │  • Cordis 原生挂载 sidebar.panellist + main 面板与 /api/agent-takeover
        │  • 注册 Agent 工具：takeover_list / takeover_resume / takeover_recall
        │  • 票据校验后经 sessionController 创建/复用 DSH 会话并入队派发
```

## 快速安装

环境要求：**Node.js ≥ 22.19.0**，**DSH ≥ 0.2.3**。

### 方式一：通过 npm / 插件市场安装（推荐）

```bash
# DSH Desktop
dsh plugin --profile desktop add dsh-agent-takeover

# DSH Web
dsh plugin --profile web add dsh-agent-takeover
```

> 若使用社区插件市场（如 `dshmarket` 或 DSH Plugin Marketplace），在 DSH 的 **插件 → 市场** 中搜索 `dsh-agent-takeover` 即可一键安装。

### 方式二：直接从 GitHub 仓库安装

```bash
dsh plugin --profile web add github:alvinxx1123/dsh-agent-takeover
```

### 方式三：从本地 `.tgz` 安装（开发或离线安装）

```bash
# 1. 在项目根目录打包
npm pack

# 2. 安装到 DSH Desktop（macOS）
npx -y @deepseek-ai/dsh@next plugin --profile desktop add "$PWD/dsh-agent-takeover-0.2.1.tgz"

# 3. 完全退出（Cmd + Q）并重新打开 DSH Desktop
```

### 方式四：独立浏览器面板与 CLI（无需启动 DSH）

```bash
# 启动本地可视化面板（默认监听本地 4789 端口）
node bin/dsh-takeover.js ui --port 4789 --cwd "$PWD"

# 命令行直接列出、生成胶囊或回查原文
node bin/dsh-takeover.js list --agent all --limit 30
node bin/dsh-takeover.js capsule --agent codex --session "$SESSION_ID" --detail standard
node bin/dsh-takeover.js recall --agent codex --session "$SESSION_ID" --query "AssertionError" --limit 8
```

## 使用流程

1. **发现与筛选会话**：在 DSH 左侧栏打开「跨端接力」。顶部 KPI 卡直观显示本机会话数、中断数与原日志体量；支持 `/` 快捷搜索、工作区胶囊筛选、状态标签（全部 / 中断 / 待核对 / 计划完成）以及列表/双列卡片切换。被 429 或上下文打断的近期会话会自动置顶标记「推荐接力」。
2. **预览与多选合并**：点击任意会话打开右侧「确认接力」抽屉；如需合并多条相关会话，先勾选复选框再点击底部浮条的「预览合并」。跨项目合并时需先确认唯一目标工作区。
3. **核对核心任务与下一步**：
   - 检查目标路径、Git 分支与未提交变更数；
   - 按需调整 **任务类型**（研发/论文/设计/数据/通用）、**压缩强度**（精简/标准/深度）与 **压缩引擎**（本地规则 / DSH 模型 / 自选模型）；
   - 在「交给 DSH 的下一步」与「补充要求」中直接编辑最终行动指令，修改会自动暂存到当前页草稿。
4. **按需回查原文与补录**：展开「回查原会话 · 补充上下文」，可点击里程碑按钮（如 `T1-28`）或输入关键词定位原文；默认仅展示自然语言对话，勾选「包含工具调用与报错」可查完整命令日志，点击 **「＋ 补进文档」** 即可将关键片段原样钉入交接胶囊。
5. **一键派发或沉淀经验卡**：
   - 点击 **「确认并开始接力 →」**，插件会复核工作区快照并自动创建 DSH 会话、填入交接文档并跳转到对话页；
   - 点击「更多 ▴」可查看完整 Markdown、复制、导出 `.md`，或将本次关键决策保存至项目根目录 `.dsh/takeover-lessons.md`，供后续接力自动挂载。
6. **增量接力**：当原会话后续新增了对话记录时，从「接力历史」或抽屉顶部提示点击 **「仅发送新增内容」**，即可只把检查点之后的增量内容与最新 Git 状态追加到原 DSH 会话。
7. **查看接力回执**：打开「接力历史」即可看到每个目标会话的状态、耗时、工具/回查次数、token 与脱敏回复摘要；有活跃回执时每 5 秒刷新。点 **「打开 DSH 会话」** 回到目标会话查看结果或继续处理。状态只代表交接会话的进展，不代表任务验收完成。

### 接力回执怎么读

| 状态 | 含义 |
| :--- | :--- |
| 已入队 | 目标 DSH 会话已接受派发，尚未开始首轮 |
| 执行中 | 首轮已开始 |
| 工具运行中 | 有工具调用正在执行，不会被判为卡住 |
| 首轮结束 | 该轮 Agent 已返回；不代表任务验收完成 |
| 疑似卡住 | 默认 120s 未开始，或 300s 无新进展；有工具运行时不会误报 |
| 出错 / 已中止 | `turn/end` 返回 error、aborted 等结束原因 |
| 已被新接力接续 | 同一目标会话又收到了新的增量接力 |

## DSH Agent 工具调用

插件同时向 DSH 注册了 3 个原生工具，你也可以在任意对话中直接让模型调用：

| 工具名 | 作用与核心参数 |
| :--- | :--- |
| `takeover_list` | 列出本机可接力会话（支持 `agent`、`cwd`、`limit`） |
| `takeover_resume` | 生成单会话或多会话交接胶囊（支持 `session_id` / `session_ids`、`detail`、`task_type`、`supplements`、`pinned_turns`） |
| `takeover_recall` | 在不重新读取整段日志的前提下，按关键词或轮次范围回查原文（支持 `query`、`start_turn`、`end_turn`、`offset`） |

## 自定义适配器配置

在 `~/.dsh/agent-takeover-adapters.json` 中声明 JSON 数组即可接入其他本地 Agent 日志（支持 `jsonl`、`json`、`markdown-dir` 三种格式）：

```json
[
  {
    "id": "zcode",
    "label": "ZCode",
    "format": "jsonl",
    "roots": ["~/example-agent/sessions"],
    "filePattern": "*.jsonl",
    "roleField": "message.role",
    "contentField": "message.content",
    "sessionIdField": "sessionId",
    "cwdField": "cwd"
  }
]
```

## 隐私与安全边界

- 原始会话日志文件**全程只读**，不会修改或删除任何外部 Agent 数据。
- 默认使用**本地规则引擎**，不向任何外部服务器发送数据。
- 敏感凭证（API Key、Token、邮箱、长数字标识等）在生成胶囊与模型外发前均经过规则脱敏。详情见 [隐私与数据流说明](docs/privacy.md)。

## 开发与测试

```bash
# 运行全部 32 项单元测试
npm test

# 运行解析与缓存性能基准
npm run benchmark

# 生成本地安装包
npm pack --offline --ignore-scripts
```

## License

[MIT](./LICENSE)
