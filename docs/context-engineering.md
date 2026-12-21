# 跨 Agent 会话交接的实现依据

## 从现有系统与研究中选择了什么

| 公开来源 | 可借鉴的机制 | 本插件的实现 |
|---|---|---|
| [Codex 的 compact 提示模板](https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/compact/prompt.md) | 将交接写给接手的模型，区分进展、约束与剩余任务 | 胶囊中分离要求时间线、已完成计划、用户确认的下一步、工作区和回查入口。 |
| [OpenAI Agents SDK 的短期会话管理](https://developers.openai.com/cookbook/examples/agents_sdk/session_memory) | 近期窗口与摘要各有取舍，纯裁剪容易丢失远处的约束 | 首轮与最后一次有效要求优先，先筛出显式约束，再按剩余额度选近期消息。中间遗漏在面板可见。 |
| [Anthropic 的上下文工程实践](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) 与 [长期任务实践](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | 活动上下文保持精简，借助项目文件和按需检索重新建立状态 | 实时核对暂存与未暂存 Git、读取规范、显式保存经验卡。工具输出保留可定位的记录位置。 |
| [LangGraph 持久化](https://docs.langchain.com/oss/python/langgraph/persistence) | 按线程保存检查点，用已确认状态恢复 | 最近 100 条成功派发保存来源、目标会话、目录、分支、记录数与前缀摘要。增量只应用于该目标会话，不能恢复外部 Agent 的内存。 |
| [The Complexity Trap](https://arxiv.org/abs/2508.21433) | 软件工程任务中，省略部分旧工具观察值得作为模型摘要的对照基线 | 本地规则优先压缩只读工具噪音，保留失败及有证据的重试，模型精炼由用户另行触发。 |
| [Recoverable Context Compression for Long-Horizon LLM Agents](https://arxiv.org/abs/2612.12493) | 通过可解析的书签恢复被移出活动上下文的记录 | Codex 与 Claude JSONL 使用字节位置、长度、记录内序号和内容摘要。回查按原记录重解码并在命中点附近分页。 |
| [Claude ↔ Codex Bridge](https://github.com/nerln/claude-codex-bridge) 与 [open-handoff](https://github.com/luan844/open-handoff) | 前者保留来源关系与项目位置，后者强调分支隔离 | 在 DSH 使用宿主会话 API 写入交接提示，保留来源映射。在目标分支改变时拒绝增量。 |
| [kaectx](https://github.com/danPoku/kaectx) | 本机搜索会话，通过工具向 Agent 提供结果 | 沿用 DSH 原生三个工具和按会话检索，减少部署环节。 |

这些资料用于设计取舍。论文和第三方项目的结果没有移植为本插件的性能结论。本版没有使用向量数据库、付费重排或跨 Agent 私有状态反序列化。

## 记忆分层

1. **单次交接**存放当前目标、约束、下一步和引用。手工确认的步骤高于模型建议。Git 只能说明文件事实，不能决定用户的意图。
2. **可检索证据**保留在原日志。检索按来源、会话、轮次与字符位置回取。原文件被移走或重写后，旧引用可能不可用。
3. **接力历史**面向同一来源与 DSH 目标之间的连续性。只在宿主接受后推进检查点。原会话内容无法证明目标会话里后来做了什么，所以增量要交给之前的 DSH 会话。
4. **项目经验**由人审核后写入项目，普通操作和历史错误不会自动变成长期要求。

## 质量评估边界

基准脚本测量扫描、重扫、生成与尾部检索耗时。单元测试覆盖约束保留、错误恢复、重写检查、版本一致性和失败重试。后续若要比较模型效果，应在同一组已授权任务上盲测本地规则与模型精炼，分别记录首个正确动作、遗漏约束、错误重复、额外回查和总输入量。仅看压缩率不能判断接手质量。
