# RiskPilot Harness

本次参考本地 oh-my-pi，基准提交 `b9c5746e9b080a716b02add894116a3e45c072cd`。实现为适合 Bun/SQLite 稽查助手的独立模块，没有把 OMP 整个 CLI 或依赖树引入项目，也没有改动 OMP 源码。

## 对照与迁移清单

| OMP 机制/参考位置 | RiskPilot 落地 | 边界 |
|---|---|---|
| packages/agent/src/agent-loop.ts | harness/runtime.ts：模型→工具→结果→下一轮 | 单 Agent，不包含终端事件协议 |
| packages/agent/src/types.ts beforeToolCall/afterToolCall | HarnessHooks.beforeTool/afterTool | 校验后拦截、观察结果；暂不允许改写工具参数，避免执行/回放不一致 |
| 同文件 pre-model / turn hooks | beforeModel / beforeFinalize | 模型调用前扩展与最终回复检查；所有异步钩子受超时和取消约束 |
| agent-loop.ts shared/exclusive | harness/tools.ts：最多3个共享任务，独占任务为屏障 | 查询与客户证据会更新调查上下文，标为独占；SQLite同步查询本身不会变成CPU并行 |
| 工具结果持久化/截断 | 完整结果保留tool_calls，模型只收到有界预览与artifactId | 新增get_tool_result，按offset回读，只允许本会话结果 |
| 参数校验、失败结果回传 | Zod校验、未知工具拒绝、失败作为tool消息 | 工具失败不会破坏assistant/tool配对 |
| 参数指纹/重复控制 | 同run成功只读结果复用，连续同批查询超过3次停止 | 已完成结果缓存；首次同时出现的相同共享调用不保证合并 |
| packages/ai/src/error/retryable.ts | harness/retry.ts：408/429/5xx与明确传输错误重试 | 401/403/其他4xx不重试；已输出文本的失败不自动重放 |
| 请求中止/截止时间 | 整体、模型、工具三层时限，AbortSignal与Promise race | 不遵守signal的第三方函数无法被强制杀死；内置工具同步且只读 |
| packages/agent/src/compaction/pruning.ts | context.ts：预算估算、旧结果剪枝、保留完整调用组 | 不照搬模型专属压缩；见下方上下文说明 |
| packages/agent/src/append-only-context.ts | 每次运行冻结system前缀/工具描述，逐轮追加交互 | 达到预算会裁剪，跨恢复重新构建前缀；不承诺供应商缓存命中 |
| agent steering/followUp queues | SQLite agent_queue + 安全边界注入/完成后下一任务 | 补充指令不强杀正在执行的工具；用户停止后不自动启动后续任务 |
| coding-agent session recovery | harness_checkpoints + 手动resume | 保存完整工具组；失败/取消/重启中断可恢复；不自动重发模型请求 |
| soft tool requirement/finalization hooks | 证据检查、计划检查、最多2次纠正 | 数据问题识别为保守启发式；不等于逐条数字和证据的形式化证明 |
| todo工具 | update_plan + 前端计划显示 | 最多8步、最多一个进行中步骤，简单问题无需计划 |
| telemetry | 持久化模型轮次、重试、调用耗时、上下文估算、provider usage | 没有配置价格表，因此不输出虚构成本；未接OpenTelemetry后端 |
| session UI | 重试/轮次提示、计划、队列取消、检查点继续 | 工具仍显示在总结之前 |

## 模块与执行流程

- `server/harness/service.ts`：HTTP层使用的服务，负责会话互斥、创建运行、队列和恢复入口。
- `server/harness/runtime.ts`：模型与工具执行循环。
- `server/harness/run-state.ts`：检查点持久化、流式文本、补充指令提交和运行结束状态。
- `server/harness/tool-registry.ts`：业务工具适配、计划与结果回读工具注册。
- `server/harness/finalization.ts`：最终回答的证据与计划检查。
- `server/harness/prompts.ts`：提示词加载与稳定前缀组装。
- `server/harness/tools.ts`：工具调度、缓存、权限钩子、完整结果持久化和模型预览。
- `server/harness/retry.ts`：错误分类、退避、可取消等待和操作超时。
- `server/harness/context.ts`：协议完整性和输入预算。
- `server/harness/types.ts`：配置、状态、扩展钩子和工具元数据。

正常路径：创建run → 保存初始检查点 → 消费补充指令 → 整理上下文 → 调用模型（可重试）→ 校验/调度工具 → 原子保存完整对话组 → 下一轮 → 检查最终回答 → 完成 → 如有后续队列则开启下一run。

工具收到的是验证过的参数。完整结果进入数据库；模型收到 `{artifactId,data}`，超长结果收到 `{artifactId,truncated,preview,totalChars}`。截断预览不保证完整JSON，模型应使用回读工具。回读结果再次受单次输出限制，可缩小limit继续翻页。

## 默认预算

| 项目 | 默认值 |
|---|---:|
| 模型轮数 | 16（恢复不重置） |
| 工具调用总数 | 48（恢复不重置） |
| 单轮工具数 | 8 |
| 模型额外重试 | 最多2次/轮 |
| 整次运行时限 | 180秒；手动恢复重新给予时限 |
| 单次模型操作 | 60秒 |
| 单次工具操作 | 15秒 |
| 输入上下文估算窗口 | 未配置时24,000；LLM_CONTEXT_TOKENS可覆盖，当前部署256,000 |
| 输出/余量预留 | 5,000 token；LLM_OUTPUT_RESERVE_TOKENS可覆盖 |
| 单个工具结果模型预览 | 12,000字符 |
| 共享任务并发 | 3 |

窗口和输出余量由环境变量配置并经AgentService构造参数注入，范围检查在初始化时执行。当前256,000窗口扣除5,000输出余量，输入估算预算为251,000；不是模型专用tokenizer的精确计数。轮数是实际模型轮数，额外重试另行统计；同轮仍有固定重试上限。provider未报告usage时记0，代表未获知而非实际免费。输入预算使用UTF-8字节数/2的保守估算，不是模型的精确tokenizer。

## 上下文与历史

原始会话和工具结果一直保留。提交给模型的是独立视图：当前完整交互优先，近期历史按整个run加入；当前运行达到输入预算90%时自动压缩工具结果，目标降至85%：先从旧到新保留结构化摘要，再在必要时保留最小artifact引用。最新一批结果也参与，完整原文留在tool_calls中；再按剩余预算装入旧run。不会留下无对应tool_call的tool消息，也不把未完成工具组放进回放。

调查结构化记忆来自sessions.context，当前计划来自检查点。当前实现没有额外调用模型生成语义摘要，也没有宣称摘要完整保留全部历史事实；缺失的历史需要重新查询。模型专属的Anthropic原生压缩、OpenAI远程压缩、snapcompact、分支摘要和精确tokenizer依赖未移植。

## 失败、停止与恢复

- 模型输出正文前遇到可重试错误：指数退避+抖动，参考Retry-After，上限10秒。
- 已经输出正文再断流：显示失败，不把同一段文字重复拼接。用户可从最后完整检查点继续，界面用message_replace回退未提交的部分文本。
- 完整工具组保存后恢复：直接继续模型分析。进程在组中间退出时，已经完成的只读工具记录仍可被同run参数缓存命中。
- 启动时未完成run标为interrupted，工具标为cancelled；不在没有用户动作时自动调用模型。
- 用户停止：打断模型/工具等待，保留队列；不自动启动后续任务。队列可以取消，恢复后继续处理。
- 预算耗尽、数据版本变化、旧版run没有检查点：拒绝恢复，提示新建调查。
- 恢复沿用同一个run和工具日志，不复制旧工具记录。SQLite为单进程互斥，未实现多实例分布式租约。

## API

- `POST /api/sessions/:id/messages`，`{content}`：新调查。
- `POST /api/sessions/:id/queue`，`{content,kind:"steering"|"follow_up"}`：运行中补充或排队，最多10条待处理。
- `DELETE /api/sessions/:id/queue`，`{queueId}`：取消待处理消息。
- `POST /api/sessions/:id/stop`：停止当前调查。
- `POST /api/sessions/:id/resume`，`{runId}`：恢复兼容检查点。
- `GET /api/sessions/:id`：包含plan/metrics/queue和eventCursor。
- `GET /api/runs/:id/events?after=<cursor>`：从初始快照游标之后订阅，避免旧事件覆盖较新的状态；断线由EventSource携带Last-Event-ID续读。

事件包括run_start/run_resumed、context_prepared、turn_start/turn_end、model_end、retry、tool_start/tool_end、plan_update、queue_update、steering_delivered、finalize_blocked、message_update/message_replace、run_end。

## 完成检查的实际保证

识别带地区、客户编号或“这些/该户”等指代的数据问题时，要求最新用户指令之后有对应成功结果。评分需要query_anomalies评分排序或get_customer_detail的risk章节；曲线需要load章节；工单反馈需要query_work_orders的includeFeedback。仅调用合并后的工具名不够，检查器还检查请求章节。否则纠正最多2次，再失败结束。纯知识说明和缺范围追问可直接回答。未完成计划需继续、更新计划或在正文说明缺口。

这能阻止部分“完全没查就报数据”的回答，但不验证每个数值是否与工具一一一致，也不验证所有自然语言范围、来源归属或计划完成的真实性。结果逐条引用校验、权限分区、多用户身份与正式业务写入审批仍是独立工作，不能用harness钩子存在代替这些能力。

## 不适用的OMP机制

本项目没有代码修改或shell工具，因此没有移植终端渲染、PTY、LSP、Git worktree/文件回退、编辑补丁、浏览器电脑控制、编码子Agent集群、后台命令作业、MCP动态发现。没有提供多个模型/凭据，也没有移植账号轮换和模型故障切换。没有引入工具推测执行：它依赖工具副作用和提交冲突的完整声明，目前先保证验证后执行。

这些机制不是空接口或假实现，也不会显示为已支持。

## 验证

`bun run check`、`bun test`、`bun run build`。harness测试覆盖重试分类、部分输出不重试、取消无响应provider、协议配对、上下文预算、结果限长、证据纠正、错误参数恢复、检查点继续、steering/follow-up、停止后不自动继续、计划、策略拦截、并发屏障与缓存、结果隔离、可取消等待。浏览器用离线演示验证流式展示、工具在总结上方、检查点落库和无页面JS异常。

server/agent.ts 是唯一公共导出入口，转导出 harness/service.ts 中的 AgentService；旧版执行循环已移除，HTTP入口与其他调用方使用同一实现。
