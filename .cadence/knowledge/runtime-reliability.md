# Cadence 运行可靠性：开发需求与验收边界

## 协调器

### 工具入站与最终协议分离

仅单必填工具（`cadence_knowledge({ investigation })`）启用 `PREFER_STRICT`；多可选工具不启用严格采样，避免可选字段被强塞进 `required` 或破坏 `{}`。
`normalizeDeliverArguments` 宽容吸收空占位符与轻度转义 JSON，同时严格守住权限、路径和语义边界；Owner 自动绑定 `submittedDesign`，不再要求手写 `outcomes[].forQuestions`。
双端统一 `cadence_status({ runId? })` 与 1-based 分页的 `cadence_step`，移除 `offset`/`digest` 游标。

Anchors: `src/coordinator-tools.ts#deliverParameters`, `src/coordinator-deliver-normalize.ts#normalizeDeliverArguments`, `src/coordinator-status.ts#statusToolInput`, `test/protocol-slim-regressions.test.ts`

### 一次查询应得到事实或可操作的纠错说明

首次错误指出字段和示例；同一条用户消息内的无效循环应有界停止，不影响有效工具、后续消息或已批准工作。
`CoordinatorGuard` 对 `refused: "unavailable"`、非校验服务错误与重复同参零增量只读查询保持计数透明（绝不清空 `rejected` 指纹或重置 `stalls`），连续 3 次停滞必熔断并保留 `"unchanged"` 检测。
熔断摘要只投影已知工具与字段，不转存参数、私有原文或解析错误正文；`cadence_deliver` 后禁止立即轮询 `cadence_status`。
Owner 以已验证的首个失败帧区分 `coordinator-tool-loop`，保留原生失败状态，不能覆盖取消或未知结算。

Anchors: `src/coordinator-status.ts#CoordinatorGuard`, `src/coordinator-context.ts#buildCoordinatorContext`, `src/service/conversations.ts#LiveCapture`, `test/coordinator-guard.test.mjs`, `test/protocol-slim-regressions.test.ts`

## 执行记录

### 区分进程结果、验收与展示

保留检查的原始退出状态；候选文件发生变化时指出具体路径，不得沿用先前的验收结果。
长任务优先保留调用身份、状态和最近活动；已完成记录按实际编码字节分页，淘汰与裁剪均可见。
预览限流不影响提交、验收、脱敏、取消和进程结算。
耗时以实际观察为准，不能把并发或等待时间重复算成模型推理。

Anchors: `src/service/workflow-report.ts`, `src/service/workflows/transcript.ts#TranscriptWriter`, `src/service/workflows/runner.ts`, `src/service/workflows/store.ts`, `test/workflow-runtime.test.ts`, `test/workflow-transcript.test.ts`

## 批量见证

### 将进程数量和逐文件证据解耦

仅在项目显式选择并由执行契约绑定后批量运行；逐文件核对全部声明测试的通过证据，仓库门禁仍须通过，不能靠历史报告或模型声明放行。
缺失、冲突、未知或不完整证据不得核销，禁止隐式退回单文件模式。
先用原入口验收协议和适配器；实际 Owner 支持后才能独立切换本仓库配置并比较同一候选的耗时。

Anchors: `src/service/workflows/batch.ts#validateWitness`, `src/service/workflows/acceptance.ts`, `src/service/workflows/verifier.ts`, `scripts/test-files.mjs`, `test/test-file.test.mjs`, `test/workflow-test-acceptance.test.ts`
