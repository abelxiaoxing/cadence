# Cadence 运行可靠性：开发需求与验收边界

## 协调器

### 工具入站与最终协议分离

双端提问、调查、知识和状态工具优先使用 Pi 的严格采样，不依赖供应商支持。
`cadence_deliver` 保留普通 Schema；`preparePlanArguments` 在 Pi 转换前保护命令、超时、权限、路径集合、验收类型与回答引用。
普通交付的空结果列表仅在模型入口视为省略；已提交选择时每项结果都须引用相应问题并覆盖全部答案，不能由模型提供 `choices`。
双端保留各自的 `cadence_status` 能力，只规范化无歧义占位符。

Anchors: `src/coordinator-tools.ts#preparePlanArguments`, `src/service/contracts/workflow.ts#workflowPlanInput`, `test/coordinator-tools.test.mjs`

### 一次查询应得到事实或可操作的纠错说明

首次错误指出字段和示例；同一条用户消息内的无效循环应有界停止，不影响有效工具、后续消息或已批准工作。
分页重读、计划替换失效和授权仍由原有边界决定。
重复提示只比较失败指纹，不替代重新校验。
熔断摘要只投影已知工具与字段，不转存参数、私有原文或解析错误正文。
近期运行及调查 ID 是参考，不是确认、观察未知结果或执行许可；复用调查先核对引用来源。
Owner 以已验证的首个失败帧区分 `coordinator-tool-loop`，保留原生失败状态，不能覆盖取消或未知结算。

Anchors: `src/coordinator-status.ts#CoordinatorGuard`, `src/coordinator-context.ts#buildCoordinatorContext`, `src/service/conversations.ts#LiveCapture`, `test/coordinator-guard.test.mjs`, `test/service-conversation-workflow.test.ts`

## 执行记录

### 区分进程结果、验收与展示

预期基线失败首次结算时就标明，保留原始退出状态。
长任务优先保留调用身份、状态和最近活动；已完成记录按实际编码字节分页，淘汰与裁剪均可见。
预览限流不影响提交、验收、脱敏、取消和进程结算。
耗时以实际观察为准，不能把并发或等待时间重复算成模型推理。

Anchors: `src/service/workflow-report.ts`, `src/service/workflows/transcript.ts#TranscriptWriter`, `src/service/workflows/runner.ts`, `src/service/workflows/store.ts`, `test/workflow-runtime.test.ts`, `test/workflow-transcript.test.ts`

## 批量见证

### 将进程数量和逐文件证据解耦

仅在项目显式选择并由执行契约绑定后批量运行；`red-green` 模式下每个行为文件仍须独立先红后绿，`verify-green` 模式下验证全部声明测试文件与仓库门禁，不能靠历史报告或模型声明放行。
缺失、冲突、未知或不完整证据不得核销，禁止隐式退回单文件模式。
先用原入口验收协议和适配器；实际 Owner 支持后才能独立切换本仓库配置并比较同一候选的耗时。

Anchors: `src/service/workflows/batch.ts#validateWitness`, `src/service/workflows/acceptance.ts`, `src/service/workflows/verifier.ts`, `scripts/test-files.mjs`, `test/test-file.test.mjs`, `test/workflow-test-acceptance.test.ts`
