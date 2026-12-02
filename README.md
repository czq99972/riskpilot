# RiskPilot

Bun + React + SQLite 的本地电力稽查助手。业务数据为样例参考与合成数据，支持临时用电调查、工具调用、流式回复与检查点恢复。

## 启动

```sh
bun install
bun run start
```

默认访问 http://localhost:4317。模型配置见 `.env.example`；未配置模型时使用离线演示。`bun run dev` 会构建前端并监听后端修改；修改前端后需要重新执行 `bun run build`。

## 代码导航

```text
server/
  index.ts                 HTTP 路由、静态文件与 SSE
  agent.ts                 AgentService 的公共导出入口
  harness/
    service.ts             会话互斥、启动、排队与恢复
    runtime.ts             模型与工具执行循环
    run-state.ts           检查点、消息更新、队列提交与结束状态
    tool-registry.ts        业务工具适配与内置工具注册
    tools.ts               工具调度、缓存、限长与结果持久化
    finalization.ts        最终回答检查
    context.ts             上下文预算与协议配对
    retry.ts               超时、取消与退避重试
    prompts.ts             提示词加载与组装
    types.ts               Harness 接口和默认预算
  tools.ts                 5个模型业务工具的统一入口
  business-tools.ts        内部业务查询与兼容实现
  investigation/           评分、曲线、时间线与工单计算模块
  provider.ts              模型协议适配、流解析与离线演示
  db.ts                    数据库结构及存储访问
  seed.ts                  mock 数据初始化
  fixtures/                从来源样例提取的数据
  prompts/                 系统与运行约束提示词
  skills/                  临电调查流程
src/
  main.tsx                 React 挂载入口
  App.tsx                  页面组合与用户操作
  components/              侧栏、消息卡片和输入区
  hooks/useRunEvents.ts    SSE 生命周期及文本更新批处理
  lib/api.ts               HTTP 请求封装
  style.css                页面样式
shared/types.ts            前后端共享的数据类型
tests/                     mock 与 Harness 行为测试
```

新增业务查询放在业务工具层；运行预算、重试、工具调度等放在 Harness；组件通过回调发出操作，网络和状态协调留在 App/Hook。避免重新把数据库写入、工具定义、事件订阅和 JSX 堆进同一个函数。

## 格式与检查

```sh
bun run format        # 统一格式化源码与测试
bun run format:check  # 只检查格式，不改文件
bun run check         # TypeScript 类型检查
bun test              # 行为测试
bun run build         # 构建前端
```

使用 Prettier 和 EditorConfig：2 空格缩进、100 列目标宽度、单引号、分号和尾随逗号。代码不手动压缩成单行；生产资源由构建脚本压缩。格式检查排除数据文件、构建产物和文档目录。

数据口径见 [mock 数据说明](docs/MOCK_DATA.md)，运行机制和限制见 [Harness 说明](docs/HARNESS.md)。

## 源码可读性约定

方法、类型和不同职责的逻辑段之间保留空行；条件与循环使用完整花括号，不把多个操作压在同一行。模块职责、关键流程、恢复边界与配置项使用中文注释；注释重点解释约束和原因，协议字段与代码标识符保留原名。Prettier 负责基础排版，不能替代逻辑分段和注释审查。

## 常用调查问题与证据接入

已扩展全省/市县分布、连续命中、双主题交集、客户时间线、可解释演示评分、客户曲线特征、工单原因与核查草稿工具。支持范围、评分假设和19条问题对应关系见 [Query覆盖与验收](docs/QUERY_COVERAGE.md)。模型只暴露5个业务工具，统一入口位于 `server/tools.ts`；底层实现位于 `server/business-tools.ts` 和 `server/investigation/`。

`bun run import:evidence /absolute/path/evidence.json` 可导入经过校验的客户分时点与核查事件。默认数据没有真实客户曲线或审核事件；缺证时明确返回未知，不使用模板冒充客户数据。评分为版本化演示规则，草稿不会派单，反馈分析不会训练或发布模型。

模型窗口可通过 `.env` 中的 `LLM_CONTEXT_TOKENS` 配置（当前256000），`LLM_OUTPUT_RESERVE_TOKENS` 默认5000。接近预算时自动压缩工具结果为结构化摘要和原文引用；这是确定性字段摘取，不是模型生成的语义摘要。`/api/config` 返回当前生效预算。
