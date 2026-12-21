/** Simplified Chinese for the WebUI. Keys are the English source text, which
 * stays the default and the fallback; `{name}` marks an interpolated value.
 * Error codes, identifiers, commands and recorded content are never translated. */
export const zh = {
  "Workflow role defaults": "工作流角色默认模型",
  "Workflow role models": "工作流角色模型",
  "Requested thinking: {level}": "配置的思考级别：{level}",
  "Unavailable: {model}": "不可用：{model}",
  "Conversation model: {model}": "沿用对话模型：{model}",
  "Change a role model for this run": "仅为本次运行更换角色模型",
  "Use the conversation model": "沿用对话模型",
  "Change {role} in run {id} from {previous} to {model}? Only new agents in this run will change. Workers already preparing or running keep their model.":
    "将运行 {id} 的{role}模型从 {previous} 更换为 {model}？仅影响本次任务之后启动的代理，准备中或运行中的代理保留原模型。",
  "Workflow role": "工作流角色",
  "Confirm change": "确认更换",
  "Save workflow default": "保存角色默认值",
  "Message received": "消息已接收",
  "Show the latest path before acting on the current plan.":
    "请先回到最新路线，再验证或批准当前计划。",
  "View current plan": "查看当前方案",
  "Use Start implementation on the plan card. Your draft was not sent.":
    "请在待确认方案卡片上点击「开始实施」。草稿未发送。",
  "Hide current plan": "收起当前方案",
  "Wait for the current reply before changing mode.":
    "请等当前回复结束后再切换模式。",
  "This plan is read-only; implementation needs a new proposal.":
    "此计划只读；要实施需要新的计划。",
  "What approval allows": "批准范围",
  "Edit the working copy directly; keep edits on failure. No commit or merge.":
    "直接编辑工作副本；失败时保留改动。不提交或合并。",
  "This plan requests local branch delivery but has no bound target.":
    "此计划要求本地分支交付，但尚未绑定目标。",
  "The service can request repairs, but cannot relax acceptance or waive a declared check.":
    "服务可要求修复，但不能放宽验收条件或豁免任何已声明的检查。",
  "Before editing:": "修改前检查：",
  "Fixed runner inputs:": "固定验证输入：",
  "Test argv:": "逐文件测试参数：",
  "Batch test argv:": "批量测试参数：",
  "This saved agreement is read-only; its declared paths and commands are fixed.":
    "此已保存的协议只读，列出的路径和命令固定不变。",
  "Dependency installation is authorized under this agreement.":
    "可在本协议授权范围内安装依赖。",
  "Dependency installs are limited to the listed setup commands.":
    "仅限通过列出的准备命令安装依赖。",
  "{path} (candidate only, from {source} in your checkout)":
    "{path}（仅候选工作树，链接到原检出的 {source}）",
  "{path} (candidate and child worktrees, from {source} in your checkout)":
    "{path}（候选工作树和子工作树，链接到原检出的 {source}）",
  "Setup once in the isolated candidate: {names}.":
    "仅在隔离的候选工作树中运行一次准备命令：{names}。",
  "Setup in the isolated candidate and each child worktree: {names}.":
    "在隔离的候选工作树和每个子工作树中运行准备命令：{names}。",
  "The listed setup runs in your working copy.":
    "列出的准备命令在你的工作副本中运行。",
  "No dependency installation.": "不安装依赖。",
  "No push, publication or deployment.": "不推送、发布或部署。",
  "Plan validation is currently unavailable.": "当前无法验证计划。",
  "Restore execution before approval.": "请先恢复执行服务，再批准计划。",
  "Validation required before approval.": "批准前需先验证计划。",
  "Proposed changes": "此次变化",
  "Decisions and non-goals": "已确认决定与保留项",
  "Assumptions confirmed by approval": "批准即确认的假设",
  "Selected results and conditions": "所选结果与执行条件",
  "Technical details": "技术详情",
  "Design choices": "设计选项",
  "Collapse design choices": "收起设计选项",
  "Expand design choices": "展开设计选项",
  "Jump to question": "跳转到问题",
  Answered: "已回答",
  "Use remaining recommendations": "其余采用推荐项",
  "Question {current} of {total}": "第 {current} / {total} 题",
  "View trade-offs": "查看取舍",
  "Previous question": "上一题",
  "Next question": "下一题",
  "Continue later": "稍后继续",
  "Resume choices": "继续作答",
  "Saving answer…": "正在保存回答…",
  "Requesting your plan…": "正在请求方案…",
  "Waiting for your plan…": "正在等待方案…",
  "The plan request failed.": "方案请求失败。",
  "The plan request was stopped.": "方案请求已停止。",
  "This reply did not produce a plan.": "本轮回复没有生成方案。",
  "The plan request outcome is unknown. Nothing is being retried.":
    "无法确认方案请求的结果，不会自动重试。",
  "Previous design agreement. Read-only in this context.":
    "之前的设计协议，在当前上下文中仅供查阅。",
  "No verified plan for these choices on this path.":
    "当前路线没有可核实为本批选择结果的方案。",
  "The Engineer may edit repository files for this agreement, including relevant documentation and project knowledge.":
    "工程师可在协议范围内修改仓库文件，包括相关文档和项目知识。",
  "Back to plan status": "返回方案",
  "Plan request not sent. Choose an answer to try again.":
    "方案请求未发送。请重新选择答案以重试。",
  "Discard typed answer": "放弃未采用的回答",
  "Review choices": "查看或修改选择",
  "{answered} of {total} questions answered":
    "已回答 {answered} / {total} 个问题",
  "The last answer requests a plan, not implementation.":
    "答完后将根据你的选择获取方案，不会开始实施。",
  "Plan identity": "计划标识",
  "The source stays unchanged. Original terms and checks apply. Starting commit: {base}.":
    "不改动原现场，保留原协议及检查。起始提交：{base}。",
  "Restore frozen inputs unchanged.": "原样恢复冻结输入。",
  "Must fail again before restoring implementation. Frozen tests and fixtures: {files}.":
    "恢复实现前必须重新见证红例。冻结测试和夹具：{files}。",
  "Review the exact test changes before approving. A failing test alone does not prove equivalent coverage.":
    "批准前请核对以下测试修订。出现红例本身不能证明验收标准未被放宽。",
  "Reported defect: {reason}": "报告的缺陷：{reason}",
  "Reported evidence: {evidence}": "报告的证据：{evidence}",
  "Why coverage is preserved: {reason}": "保留验收标准的说明：{reason}",
  "Preserved files: {files}, including {frozen} frozen inputs.":
    "保留了 {files} 个文件，其中 {frozen} 个为冻结输入。",
  "Prepare a continuation plan for run {id}. Keep all acceptance conditions and show any proposed test fixes. Do not start work.":
    "请为运行 {id} 准备接力方案。保留全部验收条件，展示拟议的测试修订。不要开始执行。",
  "Draft a continuation request": "起草接力请求",
  "Ask Cadence to check whether the preserved work can be continued under a new approval.":
    "可请 Cadence 核对保留现场，准备需重新批准的接力方案。",
  "Deletions: {files}.": "将删除：{files}。",
  "Retained continuation": "保留现场接力",
  "Continues from retained worktree of run {id} ({count} preserved files): {files}.":
    "从运行 {id} 保留的工作树继续（共 {count} 个保留文件）：{files}。",
  Recommended: "推荐",
  Acceptance: "验收",
  "Other idea": "其他想法",
  "Use this answer": "采用这项回答",
  "Choices saved": "选择已保存",
  quality: "质量整理",
  "Thinking in progress": "思考进行中",
  "Thinking activity ended": "思考活动已结束",
  "Process steps: {count}": "过程记录：{count} 步",
  "{count} steps completed": "已完成 {count} 步",
  "Show steps": "展开过程",
  "Hide steps": "收起过程",
  "Thinking content unavailable": "思考内容不可用",
  "Thinking content is not streamed. Readable recorded thinking can be opened after it is saved.":
    "不传输思考正文；可读取的思考内容落盘后可展开查看。",
  "Incomplete model response": "未完成的模型响应",
  "Waiting for model output": "正在等待模型输出",
  "Model is thinking": "模型正在思考",
  "Generating reply": "正在生成回复",
  "Generating tool arguments": "正在生成工具参数",
  "Repeating output": "持续重复输出",
  "Upstream interrupted; retry {attempt}/{maxAttempts} in {seconds}s. Completed tool results are kept.":
    "上游响应中断，{seconds} 秒后进行第 {attempt}/{maxAttempts} 次重试。已完成的工具结果已保留。",
  "Retrying the model request ({attempt}/{maxAttempts}); completed tool results are kept.":
    "正在重试模型请求（{attempt}/{maxAttempts}）；已完成的工具结果已保留。",
  "The provider said: {reason}": "供应商返回：{reason}",
  "The model request failed and automatic retries did not recover it.":
    "模型请求失败，自动重试后仍未恢复。",
  "The connection changed; your model and draft are kept. Send again when ready.":
    "连接已变化，模型选择和草稿都在，请重新发送。",
  "Choose now; the model is verified when you send.":
    "现在选择模型，发送时验证可用性。",
  "Validate the plan with this model before approving it.":
    "请先使用此模型重新核验计划，再确认实施。",
  "Restore execution and validate plan": "恢复执行服务并核验计划",
  "Validate plan again": "重新核验计划",
  "Validating plan…": "正在核验计划…",
  "Previous execution context": "核验前的执行上下文",
  "Validating the plan; nothing is approved yet.":
    "正在核验计划；尚未批准任何实施。",
  "Reading the validated plan…": "正在读取核验后的计划…",
  "The plan is unchanged; its execution context was revalidated. Confirm implementation below. Nothing was approved.":
    "计划未变，执行上下文已重新核验。请在下方确认实施；尚未批准任何实施。",
  "Repository or execution-environment evidence changed. Review the current context before confirming.":
    "仓库或执行环境的核验证据已变化，请查看当前上下文后再确认。",
  "Validation may start the execution service and apply this model choice; nothing is sent or implemented, and confirmation comes afterward.":
    "核验可能启动执行服务并应用此模型；不会发送消息或实施，核验后仍需确认。",
  "Plan validation did not finish ({code}). Nothing was approved; read the plan before trying again.":
    "计划核验未完成（{code}）。未批准任何实施；请先读取当前计划，再决定是否重试。",
  "Preparing execution…": "正在准备执行环境…",
  "Checking execution state…": "正在确认执行状态…",
  "Execution state unavailable": "执行状态暂时无法确认",
  "Model list unavailable": "模型目录读取失败",
  "Last used: {model}": "上次使用：{model}",
  "Last used model; availability is checked when you send.":
    "上次使用的模型，发送时会验证其可用性。",
  "Execution is being prepared for your Send; models load when it is ready.":
    "正在为本次发送准备执行环境，就绪后会加载模型。",
  "The model list changed; choose again from the current list.":
    "模型列表已变化，请从当前列表重新选择。",
  "The choice was not confirmed; check the current model before choosing again.":
    "选择结果尚未确认，请先查看当前模型，再决定是否重新选择。",

  "History unavailable: {reason}.": "无法读取历史记录：{reason}。",
  "History workspace does not match the selected project":
    "历史工作区与所选项目不匹配",
  "History anchor does not match the selected workspace":
    "历史链接与所选工作区不匹配",
  "History identity not confirmed": "未能确认历史工作区的身份",
  "Reading history…": "正在读取历史记录…",
  "The context changed ({code}); read the current state before trying again.":
    "上下文已变化（{code}），请先读取当前状态再重试。",
  "Status details": "状态详情",
  "Connection status: {state}": "连接状态：{state}",
  "Execution stopped": "执行服务已停止",
  "Execution not started": "执行服务尚未启动",
  "Browsing only": "仅浏览",
  "Last known state": "仅有上次读取的状态",
  "Sign-in required": "需要重新登录",
  "Sign in again": "重新登录",
  Connected: "已连接",
  "Viewer access not confirmed": "未能确认此入口可连接执行服务",
  "No recent update from the task connection": "最近未收到任务实时连接的更新",
  "The task connection closed": "任务实时连接已关闭",
  stopped: "已停止",
  "Waiting for current state from this connection.":
    "正在等待此连接返回最新状态。",
  "The execution service runs independently; browsing history does not attach it to this workbench.":
    "执行服务独立运行；浏览历史不会把它接入此工作台。",
  "Workbench observation: {code}.": "工作台入口读取：{code}。",
  "Viewer observation: {code}.": "页面状态读取：{code}。",
  "Context changed; refresh before confirming a plan.":
    "上下文已变化，刷新后再确认计划。",
  "Toggle conversation navigation": "展开或收起会话导航",
  "Toggle workspace panels": "展开或收起辅助面板",
  "Conversation navigation": "会话导航",
  "Conversation history could not be read; this is not an empty history.":
    "无法读取会话历史；这不代表没有历史记录。",
  "Models can be chosen once the conversation and execution state are read.":
    "读取当前会话和执行状态后才能选择模型。",
  "Cadence state unavailable": "Cadence 状态未确认",
  "Read the current execution state before approving this plan.":
    "请先读取当前执行状态，再批准此计划。",
  "Wait for the current reply before approving this plan.":
    "请等待当前回复结束，再批准此计划。",
  "Confirming plan approval…": "正在确认计划审批结果…",
  "Checking approval request {id}; it is not sent again.":
    "正在查询审批请求 {id} 的结果；不会重复提交。",
  "Read the current conversation context before approving this plan.":
    "请先读取当前会话上下文，再批准此计划。",
  "Conversation folder:": "会话目录：",
  "Conversation content has not been read yet.": "尚未读取到会话内容。",
  "The last Send is not yet confirmed. No message is resent.":
    "上次发送的结果尚未确认，不会重发消息。",
  "Sending…": "正在发送…",
  "Sending is unavailable until the conversation is read; your draft stays here.":
    "读取会话前无法发送，草稿会留在这里。",
  "Conversation state is not current. Previously read content may be shown; this does not mean work has stopped.":
    "会话状态尚未更新。页面可能显示之前读取的内容，这不表示工作已停止。",
  "Not read yet": "尚未读取",
  "Turns in this conversation: {count}": "本会话轮次：{count}",
  "Context {used} / {window} · {percent}%":
    "上下文 {used} / {window} · {percent}%",
  "Context {used} tokens": "上下文 {used} tokens",
  "Context window in use": "上下文窗口占用",
  "Measuring latency": "正在测量延迟",
  "Network latency: {ms}ms (fastest request of the last minute, from send to the first reply byte).":
    "网络延迟：{ms}ms（最近一分钟内最快的请求，从发出到收到回复首字节）。",
  "Cache hit": "缓存命中",
  "Cache hit: {rate} · read {read} · write {write} · miss {miss} (of {input} input tokens)":
    "缓存命中：{rate} · 缓存读取 {read} · 缓存写入 {write} · 未命中 {miss}（共 {input} 输入 token）",
  "Summed over every usage record of this session, across every path.":
    "按本会话全部用量记录累计，包含所有对话路线。",
  "Context size as of the last completed model response ({model}). Messages after that response are not counted.":
    "上下文大小以最近一次完成的模型回复（{model}）为准，不包含那次回复之后的消息。",
  "The model list states no context window for this model, so no percentage is shown.":
    "模型列表没有给出这个模型的上下文窗口，因此不显示占比。",
  Working: "工作中",
  "Collapse panel": "收起面板",
  "No matching files": "没有匹配的文件",
  "Tool call in progress": "工具调用进行中",
  "Tool result recorded": "已记录工具结果",
  "Tool error recorded": "已记录工具错误",
  "No tool result yet": "暂无工具结果",
  "Show arguments and output": "查看参数与输出",
  "Nothing more is recorded for this call.": "此调用没有更多记录。",
  Output: "输出",
  "Error output": "错误输出",
  "Reading files…": "正在读取文件…",
  "Plan approval is currently unavailable.": "当前无法批准此计划。",

  "History configuration differs; this activity is read-only.":
    "历史读取配置不同；此活动只读。",
  "Discovered session": "发现的会话",
  "Active Pi work": "Pi 活动工作",
  "Activity list may be incomplete; work not shown here may still be running.":
    "活动列表可能不完整；未显示的工作可能仍在运行。",
  "Unattributed work": "无法归属的工作",
  "Terminal turn (read-only)": "终端回合（只读）",
  "Cadence turn": "Cadence 回合",
  "Cadence workflow": "Cadence 工作流",
  "Status up to date": "状态最新",
  "Status out of date": "状态已过期",
  "Unknown activity": "活动状态未知",
  "Activity was found, but its history is not readable yet and no transcript was created.":
    "已发现活动，但历史记录尚不可读，未创建或伪造对话记录。",
  turn: "回合中",
  settling: "收尾中",

  "Complete delivery agreement": "完整交付约定",
  "Implementation route updates": "实现路线调整次数",
  "Earlier workflow steps": "更早的执行步骤",
  "Earlier agent activity": "更早的 Agent 活动",
  "Older activity is no longer retained.": "更早的活动记录已超出保留范围。",
  "Expected baseline failure observed": "基线符合预期（已复现失败）",
  recovering: "自动诊断与恢复",
  learning: "沉淀项目知识",
  knowledge: "项目知识",
  "Not executed": "未执行",
  "Not merged; delivered on the task branch": "未合入；已交付到任务分支",
  "Not recorded": "未记录",
  "Task branch": "任务分支",
  "Task worktree": "任务工作区",
  "Delivery target": "交付目标",
  "Worktree preparation": "工作区准备",
  "Last confirmed checkpoint": "最近确认的检查点",
  "Managed dependency links ({count}): {paths}; each selected worktree gets a private dependency copy, unlinked after identity verification.":
    "托管依赖链接（{count} 项）：{paths}。每个选定的工作树使用独立副本，清理时先核验链接身份。",
  "Candidate commit": "候选提交",
  "Candidate acceptance": "候选验收",
  "{count} frozen test file(s) and repository checks passed":
    "{count} 个冻结测试文件和仓库门禁已通过",
  "{count} named case(s) and repository checks passed":
    "{count} 项具名用例和仓库门禁已通过",
  "Required commands and repository checks passed": "指定命令和仓库门禁已通过",
  "Verify and land the candidate on the local target branch.":
    "验证候选提交并合入本地目标分支。",
  "Quality cleanup": "整体质量整理",
  "changed files": "个文件有改动",
  Reverted: "已撤回",
  "Checks and automatic Agent review passed": "检查和自动 Agent review 已通过",
  "Accepted with {count} of {total} checks set aside by a recorded deviation; the others and the automatic Agent review passed":
    "已验收：{total} 项检查中有 {count} 项被已记录的偏离搁置，其余检查和自动 Agent review 已通过",
  "set aside by a recorded deviation": "已被记录的偏离搁置",
  Assignments: "子任务",
  "Assignment: {state}": "子任务：{state}",
  "{count} running": "{count} 个运行中",
  "{count} queued": "{count} 个排队中",
  "{count} done": "{count} 个已完成",
  "{count} failed": "{count} 个失败",
  "{count} superseded": "{count} 个已被取代",
  "dropped by route revision {revision}": "在第 {revision} 次路线修订中取消",
  "added or rewritten by route revision {revision}":
    "由第 {revision} 次路线修订新增或改写",
  "after {ids}": "在 {ids} 之后",
  "own worktree": "独立工作区",
  integrated: "已合回",
  "kept for inspection": "保留待查看",
  "Only the steps on this page are grouped below; other pages hold more.":
    "下面只归类了本页的步骤，其他分页还有更多步骤。",
  "Route revisions": "路线修订",
  "Paths added to the write scope after approval:":
    "批准之后加入写入范围的路径：",
  "delivered with 1 deviation": "交付时有 1 处偏离",
  "delivered with {count} deviations": "交付时有 {count} 处偏离",
  "Deviations from the agreement": "与约定的偏离",
  "Deviations from the agreement: {count}": "与约定的偏离：{count} 处",
  "Each is an acceptance item or decision that could not be met as written, with what was delivered instead; the automatic Agent review, not a person, confirms each one.":
    "每一处都是无法按原文满足的验收项或决定，以及实际交付的替代结果；由自动 Agent review 而非人工逐条确认。",
  "Could not be met": "无法满足",
  Why: "原因",
  "Delivered instead": "实际交付",
  "Checks set aside": "搁置的检查",
  None: "无",
  "Recorded at": "记录于",
  "route revision {revision}": "第 {revision} 次路线修订",
  "Local integration": "本地合回",
  "Post-merge checks": "合回后检查",
  "together with other deliveries, as {tip}":
    "与其他交付一起验证，链尾提交 {tip}",
  "Target branch update": "目标分支更新",
  "Fast-forward in {worktree}; uncommitted changes to {count} files carried over, as they were in {backup}":
    "在 {worktree} 中快进；{count} 个文件的未提交改动已带到新提交上，原样保存在 {backup}",
  "Fast-forward in {worktree}": "在 {worktree} 中快进",
  "Branch reference only; no worktree had it checked out":
    "仅移动分支引用；没有工作树检出该分支",
  "Worktree cleanup": "工作区清理",
  "Task branch delivery": "任务分支交付",
  "Policy: keep the task branch; no push or deployment.":
    "策略：保留任务分支；不推送或部署。",
  retained: "已保留",
  removed: "已移除",
  applied: "已合回",
  applying: "合回中",

  "Invalid image.": "图片格式无效。",
  "Wait for the current reply to finish before adding images.":
    "当前回复进行中，请等回复结束后再添加图片。",
  "Put the undelivered message back in the message box before adding images.":
    "请先将未送达的消息放回输入框，再添加图片。",
  "Add images": "添加图片",
  "Remove image: {name}": "移除图片：{name}",
  "Attached image": "附加图片",
  "Open image": "打开图片",
  "Image unavailable.": "图片暂不可用。",
  "Loading image…": "正在加载图片…",
  "Remove images before exiting Cadence.": "请先移除图片，再退出 Cadence。",
  "The selected model does not support images. Choose a vision model or remove the images.":
    "当前模型不支持图片。请选择视觉模型或移除图片。",
  "Your saved model is no longer available. Choose a model to send this message.":
    "已保存的模型已不可用。请选择一个模型来发送这条消息。",
  "The saved model could not be restored ({code}). Choose a model to continue.":
    "无法恢复已保存的模型（{code}）。请选择一个模型后继续。",
  "Use PNG, JPEG or WebP images.": "请选择 PNG、JPEG 或 WebP 图片。",
  "Image is empty.": "图片为空。",
  "Context fixed when the reply started:": "回复开始时固定的上下文：",
  "Declared write paths use the checkout root:":
    "声明的写入路径以此 checkout 根目录为基准：",
  "No model": "未使用模型",
  "Message too long: {actual} characters, maximum {max}. Not sent; draft kept.":
    "消息过长，当前 {actual} 个字符，最多支持 {max} 个字符。消息未发送，草稿已保留。",
  "Message upload failed. Nothing was sent; your draft is kept.":
    "消息正文上传失败，消息未发送，草稿已保留。",
  "This request exceeds the model's context window. Shorten the message, start a new conversation or choose a model with a larger context.":
    "本次请求超出模型的上下文容量。请缩短消息、开启新会话或选择上下文更大的模型。",
  "Pasted text {index} · {count} characters":
    "已粘贴文本 {index} · {count} 个字符",
  "Remove pasted text {index}": "删除粘贴文本 {index}",
  "The message was not sent ({code}). Its draft is kept.":
    "消息尚未发送（{code}）。草稿已保留。",
  "Execution was prepared, but the conversation was unreadable, so this message was not sent. Review it and send again.":
    "执行服务已准备就绪，但发送前无法读取会话，本次消息尚未发送。请查看后重新发送。",
  "The conversation is unreadable; Send can prepare but not submit this draft.":
    "会话暂时无法读取：发送只会准备执行服务，不会提交这份草稿。",

  "Choose a working folder to see its conversation history.":
    "选择工作目录后，即可查看它的历史会话。",
  "Choose working folder": "选择工作目录",
  "Use this folder": "使用此目录",
  "Selecting folder…": "正在选择目录…",
  "Choose a folder…": "选择目录…",
  "Choose a working folder": "选择工作目录",
  "Choose a working folder first": "先选择工作目录",
  "Choose a working folder to start.": "选择工作目录即可开始。",
  "Write a message. Choose a folder before sending…":
    "输入消息，发送前请选择文件夹…",
  "Choose a folder before sending.": "发送前请选择文件夹。",
  "Choose a folder on the service host. Nothing starts until you send.":
    "选择服务所在主机上的文件夹。发送消息前不会启动任何服务。",
  "Ready to prepare execution": "可按需准备执行服务",
  "Preparing execution for this Send…": "正在为本次发送准备执行服务…",
  "Preparation outcome is unknown ({code}); an execution service may have started. The message was not sent and its draft is kept.":
    "准备结果未知（{code}）；执行服务可能已启动。消息尚未发送，草稿已保留。",
  "Execution preparation was refused with no effect ({code}): no execution service started, the message was not sent and its draft is kept.":
    "执行服务准备被拒绝，未产生任何变更（{code}）：未启动执行服务，消息尚未发送，草稿已保留。",
  "Execution preparation was confirmed, but the message was not sent ({code}). Its draft is kept.":
    "执行服务准备已确认，但消息尚未发送（{code}）。草稿已保留。",
  "The message was not accepted ({code}). Its draft is kept.":
    "消息未被接受（{code}）。草稿已保留。",
  "Send outcome is unknown ({code}). Check the original command before sending again; nothing is retried automatically.":
    "发送结果未知（{code}）。再次发送前请先查看原命令的结果；不会自动重试。",
  "Conversation context: {code}.": "对话上下文：{code}。",
  "Conversation read: {code}.": "对话读取：{code}。",
  "Project directories: {code}.": "项目目录：{code}。",
  "Conversation activity: {code}.": "活跃对话：{code}。",
  "Workflow activity: {code}.": "活跃工作流：{code}。",
  "Recorded workflows: {code}.": "已记录的工作流：{code}。",
  "Workflow observation: {code}.": "工作流观察：{code}。",
  "Project observation: {code}.": "项目观察：{code}。",
  "Execution service: {status}": "执行服务：{status}",
  "Last seen: {count} active runs": "上次读取：{count} 个活动运行",
  "not-started": "尚未启动",

  "Loading older conversations…": "正在加载更早的会话…",
  "Reading conversation history…": "正在读取会话历史…",
  "Older conversations": "更早的会话",
  "Conversation activity unavailable.": "当前无法读取会话运行状态。",
  "Files and history drawer": "文件与历史面板",
  "History details": "历史详情",
  "History is readonly. Start new work in a conversation with /cadence.":
    "历史记录只读。请在对话中通过 /cadence 开始新工作。",

  "Cadence research, implementation and review agents appear here.":
    "Cadence 的调研、实施和审查代理会显示在这里。",
  "Subagent context": "子代理上下文",
  "Open subagent context": "打开子代理上下文",
  "Back to conversation": "返回对话",
  Back: "返回",
  Workflow: "工作流",
  "Step result": "步骤结果",
  "No result yet.": "暂无结果。",
  "The latest turn's outcome is unknown; approval waits until it is confirmed.":
    "最新一轮的结果未知，确认后才能批准。",
  "Cadence control state for this conversation is missing, incomplete or unreadable. No mode, plan or run is inferred and nothing was repaired. Start a new conversation; preserve this state for local diagnosis.":
    "此会话的 Cadence 控制状态缺失、不完整或无法读取。系统不会推断模式、计划或运行，也没有做任何修复。请新建会话；保留这些状态以便本地诊断。",
  "The last Cadence message of this conversation was not durably recorded. Its plan is not approvable and nothing was replayed or repaired. Start a new conversation; preserve this state for local diagnosis.":
    "此会话最后一条 Cadence 消息没有被持久记录。它的计划不可批准，系统没有重新执行或修复任何内容。请新建会话；保留这些状态以便本地诊断。",
  "No plan is awaiting approval.": "当前没有等待批准的计划。",
  "Cadence state unavailable; refresh the conversation before sending.":
    "暂时无法获取 Cadence 状态，请刷新会话后再发送。",
  "No transcript recorded yet; this does not mean there was no activity.":
    "尚未记录对话内容；这不代表没有活动。",
  "Tools and checks run on the service host, not in a sandbox.":
    "工具和检查直接在服务主机运行，不是安全沙箱。",
  "Plan to confirm": "待确认方案",
  "Cadence conversation": "Cadence 对话",
  "Cadence stays on. Confirm one plan before implementation.":
    "Cadence 将持续开启。确认一次计划后开始实施。",
  "Current implementation plan": "当前实施方案",
  "Start implementation": "开始实施",
  "Continue discussion": "继续讨论",
  "Cadence stays on for this conversation until you explicitly exit.":
    "本对话将持续使用 Cadence，直到你明确退出。",
  "Workflow progress": "工作流进度",
  "Open workflow details": "查看执行详情",
  "Git delivery": "Git 交付",
  "Execution context": "执行环境与模型",
  "Back to workflow": "返回执行详情",
  "Go to active step": "定位当前步骤",
  "Review change": "查看变更",
  "Timing and runtime": "时序与运行时",
  "Show workflow progress": "展开任务进度",
  "Hide workflow progress": "收起任务进度",
  "Check environment": "检查环境",
  "Prepare environment": "准备环境",
  "Implement code": "实现代码",
  "Final checks": "收尾验证",
  "Local merge": "本地合并",
  "Complete delivery": "完成交付",
  "Working copy updated": "已直接修改工作副本",
  "Discuss merging": "继续讨论合并",
  "Discuss merging {task} into {branch}.": "讨论将 {task} 合入 {branch}。",
  "Copy task branch": "复制任务分支",
  "Uncommitted changes preserved": "未提交改动已保留",
  "Expires 30 days after settlement only if it still points to the same object.":
    "结算 30 天后到期，仅在仍指向原对象时移除。",
  Understand: "理解",
  Agree: "对齐",
  Prepare: "准备",
  Implement: "实现",
  Finish: "收尾",
  Deliver: "交付",
  "Approved command": "已约定的命令",
  "Preserve behavior": "保持现有行为",
  "New behavior": "新增或修正行为",
  Research: "调研",
  "Read project knowledge": "查阅项目资料",
  "Choose options": "确认选择",
  "Prepare plan": "整理方案",
  "Reads {count}": "读取 {count}",
  "Searches {count}": "搜索 {count}",
  "Commands {count}": "命令 {count}",
  "Current activity": "当前进行",
  "No step is running right now.": "此刻没有正在运行的步骤。",
  "Time elapsed": "已用时间",
  Stop: "停止",
  researching: "调研中",
  "merged {commit}": "合并 {commit}",
  "not merged into {branch}; the result is on {task}":
    "未合入 {branch}，结果在 {task}",
  "{s}s": "{s} 秒",
  "{m}m {s}s": "{m} 分 {s} 秒",
  "{h}h {m}m": "{h} 小时 {m} 分",
  "Reading workflow…": "正在读取工作流…",
  "State unavailable is not completion; nothing is resubmitted automatically.":
    "状态不可用不代表已经完成；不会自动重新提交。",
  "Actual local merge commit:": "实际本地合并提交：",
  "Agent review is not human review; isolated checkouts and their results are kept.":
    "Agent 审查不是人工审阅；隔离的检出及其结果会保留。",
  "Exit code": "退出码",
  "Preview is truncated.": "预览已截断。",
  "Read recorded step result": "读取已记录的步骤结果",
  "Cancel workflow — request stop": "取消工作流 — 请求停止",
  "Workflow activity unavailable; work may still be running.":
    "无法读取工作流状态；工作可能仍在运行。",
  "Cadence is off. Accepted work continues; exit does not cancel it.":
    "Cadence 模式已关闭。已接受的工作继续执行；退出不会取消执行。",
  planning: "规划中",
  implementing: "实施中",
  verifying: "验证中",
  reviewing: "审查中",
  integrating: "集成中",
  finished: "已结束",
  implementation: "实施",
  git: "Git",

  "Another Cadence process is updating the project registry. Try again in a moment; if this persists, run cadence doctor on the service host.":
    "另一个 Cadence 进程正在更新项目注册表，请稍后再试；如果一直这样，请在服务所在主机运行 cadence doctor。",
  "Files appear here after you open a working folder.":
    "打开工作目录后，在这里浏览文件。",
  // Dual conversation workbench
  "This folder is unavailable. Choose another folder; nothing was moved or recreated.":
    "此文件夹不可用，请选择其他文件夹；没有移动或重建任何目录。",
  "Project registry": "项目注册表",
  "Conversation capture limit exceeded.": "对话记录已达到容量上限。",
  Files: "文件",
  "File list": "文件列表",
  "Workspace panels": "工作区面板",
  "Switch working folder": "切换工作目录",
  "Open working folder": "打开工作目录",
  "Open this folder": "打开此文件夹",
  "Opening folder…": "正在打开文件夹…",
  "Will open:": "将打开：",
  "Open {path}": "打开 {path}",
  "Folder path": "文件夹路径",
  "Type or paste a path, then press Enter": "输入或粘贴路径，按回车前往",
  "Edit path": "输入路径",
  "Current location": "当前位置",
  "Home folder": "主目录",
  "Home folder (~)": "主目录（~）",
  "Filter folders": "筛选文件夹",
  "Filter this folder…": "筛选当前文件夹…",
  "Reading folder…": "正在读取文件夹…",
  "No matching folders.": "没有匹配的文件夹。",
  "No subfolders.": "没有子文件夹。",
  "Enter a full path, for example ~/project.":
    "请输入完整路径，例如 ~/project。",
  "This folder does not exist. Check the path.":
    "找不到这个文件夹，请检查路径。",
  "This location cannot be browsed: it belongs to another account, is protected, or is not a plain folder (for example a link).":
    "无法浏览这个位置：它属于其他账户、受保护，或不是普通文件夹（例如符号链接）。",
  "This folder could not be read right now; it may lack read permission. Try again.":
    "暂时无法读取这个文件夹，可能没有读取权限，请重试。",
  "Parent folder": "上级文件夹",
  "Choose a folder on the service host. Opening starts that project's service if needed; current work keeps running.":
    "选择服务所在主机上的文件夹。打开时按需启动该项目的服务；当前工作会继续运行。",
  "New conversation": "新对话",
  "Ordinary conversation": "普通对话",
  Message: "消息",
  Send: "发送",
  "Stop response": "停止回复",
  "Waiting messages": "等待中的消息",
  "Steering: read at the model's next step": "插队：模型下一步就会读到",
  "Queued: sent when this reply ends": "排队：这条回复结束后发送",
  Withdraw: "撤回",
  "Withdraw and put back in the message box": "撤回并放回输入框",
  "Not delivered.": "未送达。",
  "Not delivered: the reply ended before this message reached the model. Nothing was replayed; send it again.":
    "未送达：回复在这条消息到达模型之前就结束了。系统没有重新发送任何内容；需要的话请重新发送。",
  "Not observed: the session could not be read when the reply ended, so whether this message was delivered was not recorded. Nothing was replayed.":
    "未读取：回复结束时会话无法读取，因此没有记录这条消息是否送达。系统没有重新发送任何内容。",
  "Put back in the message box": "放回输入框",
  "Queue behind this reply": "排在这条回复之后",
  "Queue: sent when this reply ends (Alt+Enter)":
    "排队：这条回复结束后发送（Alt+Enter）",
  "Steer this reply": "插队到这条回复",
  "Steer: read at the model's next step (Enter)":
    "插队：模型下一步就会读到（Enter）",
  "Cannot steer or queue: {reason}": "暂时无法插队或排队：{reason}",
  "Enter steers this reply · Alt+Enter queues behind it":
    "Enter 插队 · Alt+Enter 排队",
  "The running reply did not take the message ({reason}). Your text stays here.":
    "进行中的回复没有接收这条消息（{reason}）。你的文字仍在输入框里。",
  "That message has already been handed to the model and can no longer be withdrawn.":
    "这条消息已经交给模型，无法再撤回。",
  "The message was not withdrawn ({reason}).": "消息没有撤回（{reason}）。",
  "A steer carries no images; remove them or wait for the reply to end.":
    "插队消息不能带图片；请移除图片，或等回复结束后再发送。",
  "A steer does not switch the mode; send this after the reply ends.":
    "插队消息不会切换模式；请等回复结束后再发送。",
  "Eight messages already wait for this reply. Withdraw one, or wait.":
    "已有 8 条消息在等这条回复。请撤回一条，或稍等。",
  "A steer continues this reply instead of starting a new entry.":
    "插队消息会接在这条回复上，而不是另起一条。",
  "Conversation turn": "对话轮次",
  You: "你",
  Tool: "工具",
  "Latest messages": "最新消息",
  "Reading this conversation…": "正在读取对话…",
  "Reading earlier messages…": "正在读取更早的消息…",
  "Reading the rest of this message…": "正在读取这条消息的其余部分…",
  "Send outcome not yet confirmed:": "尚未确认此次发送的结果：",
  Subagents: "子代理",
  "Subagent roster unavailable": "暂时无法读取子代理列表",
  "Refresh files": "刷新文件",
  "Download file {path}": "下载文件 {path}",
  "Reference {path} in the chat (the agent reads it when needed)":
    "在对话中引用 {path}（AI 需要时读取）",
  "Link folder path {path} to the chat": "链接文件夹路径 {path} 到对话",
  "No visible files": "没有可显示的文件",
  "Close preview": "关闭预览",
  "Bounded listing; narrow the directory to see more.":
    "列表已达到显示上限，请进入更具体的目录查看。",
  "Preview truncated; this is not the whole file.":
    "预览已截断，并非完整文件。",
  // Turn steps
  "Working…": "处理中…",
  "Thinking that could not be read is not shown.": "无法读取的思考内容不显示。",
  "Show thinking": "展开思考内容",
  "No thinking text is recorded for this block.": "这段思考没有记录文本。",
  "Media is not kept.": "媒体内容未保留。",
  "Other content is not kept.": "其他类型的内容未保留。",
  // Document and fallback page
  "Cadence task workspace": "Cadence 任务工作区",
  "Presentation unavailable": "界面无法显示",
  "Reload to reconnect; accepted work keeps running.":
    "重新加载即可重新连接；已接受的工作会继续运行。",
  "The choices changed before this answer was saved.":
    "保存前选项已变化，本次答案未保存。",
  Connection: "连接",

  // Conversation-first workspace
  Conversation: "对话",
  Details: "详情",
  "Back to task": "返回任务",
  "Task {id}": "任务 {id}",
  "{kind} {id}": "{kind} {id}",
  Subagent: "子代理",
  "Recorded conversation": "已记录对话",
  "Recording details": "记录信息",
  "Field details": "原文与复制",
  "New activity — update conversation": "有新动态 · 更新对话",
  "No recorded conversations on this page.": "本页没有已记录的对话。",
  "Recent folders": "最近文件夹",
  "Conversation history": "历史对话",
  "Task conversations": "任务对话与子代理",

  // Topbar, drawers and statusbar
  Tasks: "任务",
  "Recorded views": "已记录视图",
  messages: "消息",
  tools: "工具",
  context: "上下文",
  timeline: "时间线",
  runs: "运行",
  "Export selected scope": "导出所选范围",
  "Copy token-free link": "复制不含令牌的链接",
  "Could not copy the link.": "无法复制链接。",
  "Link copied.": "链接已复制。",
  "Dismiss notification": "关闭通知",
  "Theme: {current}. Switch to {next}.": "主题：{current}。点击切换为{next}。",
  System: "跟随系统",
  Light: "浅色",
  Dark: "深色",
  Model: "模型",
  "Return — accepted work continues": "返回——已接受的工作会继续",
  Return: "返回",
  "Execution and cancellation": "执行与取消",
  "Open active task": "打开活动任务",
  "Cancel run — request stop": "取消运行——请求停止",
  "Close drawer": "关闭抽屉",
  "Pages and old outcomes are historical observations, not renewed consent.":
    "分页内容和旧结果是历史观察，不代表重新授权。",
  "Runs in the current snapshot": "当前快照中的运行",
  "Recorded runs": "已记录的运行",
  "No runs recorded in this snapshot.": "此快照中没有已记录的运行。",
  "No snapshot read yet; an empty list does not mean no work ran.":
    "尚未读取快照；列表为空不代表没有运行。",
  "Connection status is not execution outcome.": "连接状态不代表执行结果。",
  "{count} active run": "{count} 个活动运行",
  "{count} active runs": "{count} 个活动运行",
  "Active runs unavailable; missing work may still be running.":
    "无法读取活动运行；未显示的工作可能仍在运行。",
  "Resize left pane": "调整左侧面板宽度",
  "Resize right pane": "调整右侧面板宽度",

  // Detached page and app notices
  Detached: "已断开",
  "Accepted work keeps running; nothing was cancelled.":
    "已接受的工作会继续运行；没有取消任何内容。",
  "Command to check after reconnecting:": "重新连接后可查看的命令：",
  "Reconnect as a viewer": "以查看者身份重新连接",
  "Action context unavailable; refresh to read it again.":
    "操作上下文暂不可用，刷新后会重新读取。",
  "Stop requested; settlement is not yet confirmed.":
    "已请求停止；尚未确认结束。",
  "{code}; cancellation effect {effect}. Read the receipt again.":
    "{code}；取消效果 {effect}。请重新读取回执。",
  "Cancellation effect uncertain. Read the receipt again.":
    "取消效果不确定。请重新读取回执。",
  "State unavailable.": "状态暂不可用。",

  // Create task dialog
  Code: "代码",
  Goal: "目标",

  // Action dialogs
  "Close dialog — accepted work keeps running":
    "关闭对话框——已接受的工作会继续",
  "Close — accepted work keeps running": "关闭——已接受的工作会继续",
  Expires: "过期时间",
  "Expected: {output}": "预期产出：{output}",
  "Too many models are configured to list; none can be chosen here.":
    "配置的模型过多，无法列出；这里无法选择模型。",
  "{count} model not shown: its provider or model ID contains a credential value or control characters. Change that value or ID, then reopen the picker.":
    "{count} 个模型未显示：其提供方或模型 ID 包含某个凭据值或控制字符。请修改该值或 ID，然后重新打开模型选择器。",
  "{count} models not shown: their provider or model IDs contain a credential value or control characters. Change those values or IDs, then reopen the picker.":
    "{count} 个模型未显示：其提供方或模型 ID 包含某个凭据值或控制字符。请修改这些值或 ID，然后重新打开模型选择器。",
  "Command receipt": "命令回执",
  Request: "请求",
  Execution: "执行",
  "not settled": "未结束",
  Publication: "发布",
  Run: "运行",
  "metadata action": "元数据操作",
  "{status}. Nothing is re-executed.": "{status}。不会重新执行。",
  "Read receipt again": "重新读取回执",
  "Conflicting receipt refused; earlier committed facts are kept.":
    "回执冲突，已拒绝；之前提交的事实保持不变。",

  // Retained history readers
  "Recorded content fields": "已记录的内容字段",
  "Matches for {entity} on this page only; continue paging for other fields/versions.":
    "仅显示本页中实体 {entity} 的匹配项；继续翻页可查看其他字段/版本。",
  "Omitted source block:": "已省略的源块：",
  "{bytes} bytes": "{bytes} 字节",
  "Inspect full field": "查看完整字段",
  "Recording: {observed}; source: {source};":
    "记录：{observed}；来源：{source}；",
  redacted: "已脱敏",
  "no reported redaction": "未报告脱敏",
  "; omitted: {omissions}": "；已省略：{omissions}",
  ". Completeness and secret detection are not guaranteed.":
    "。不保证内容完整，也不保证识别出全部机密。",
  "Reading the full field…": "正在读取完整字段…",
  "Copied the full field; source omissions still apply.":
    "已复制完整字段；来源省略仍然适用。",
  "Copied the field; the recording is incomplete.":
    "已复制该字段；记录不完整。",
  "Clipboard unavailable.": "剪贴板不可用。",
  "Copy refused or incomplete.": "复制被拒绝或不完整。",
  "Recorded field": "已记录字段",
  "snapshot {seq}": "快照 {seq}",
  "Exact hit bytes [{start}, {end}); only this immutable field is highlighted.":
    "确切命中字节 [{start}, {end})；仅高亮这个不可变字段。",
  "Markdown page": "Markdown 页",
  "Raw page": "原始页",
  "Copy full recorded content": "复制完整记录内容",
  "Copy full retained field": "复制完整保留字段",
  "Copy canceled.": "已取消复制。",
  "Cancel copy": "取消复制",
  "Detail refused: {error}": "详情被拒绝：{error}",
  "Reading…": "读取中…",
  "Validation in progress; not an empty field.": "正在验证；并非空字段。",
  "Bytes {start}–{end} of {total}.": "第 {start}–{end} 字节，共 {total} 字节。",
  "More data.": "还有更多数据。",
  "End of field.": "字段结束。",
  Previous: "上一页",
  "Continue validation": "继续验证",
  "Next field page": "下一字段页",
  "Read unavailable.": "读取不可用。",
  "Exact entity metadata": "确切的实体元数据",
  "Entity refused: {error}": "实体被拒绝：{error}",
  "Validation in progress; not missing.": "正在验证；并非缺失。",
  "Exact stored owner and associations": "确切存储的所有者与关联",
  "Export history": "导出历史",
  "Selected {kind}: {id} · snapshot {seq}": "已选{kind}：{id} · 快照 {seq}",
  Format: "格式",
  "NDJSON public archive": "NDJSON 公开归档",
  "Readable Markdown with footer metadata": "带页脚元数据的可读 Markdown",
  "Exports the whole retained scope, not only the loaded pages; redactions and source omissions remain.":
    "导出此范围内已保留的全部内容，而不只是已加载的分页；脱敏和来源省略仍然保留。",
  "Completion is not verified here: check the downloaded file's footer; a missing footer means the download is incomplete.":
    "此处不验证下载是否完成：请检查下载文件末尾的页脚；缺少页脚即表示不完整。",
  "Download requested; completion not verified here.":
    "已请求下载；此处未验证是否完成。",
  "Download unavailable.": "无法下载。",
  "Search history": "搜索历史",
  "Case-sensitive literal query": "区分大小写的字面查询",
  "Case-sensitive literal search of {kind} {id} (snapshot {seq}); read-only, no model request.":
    "在{kind} {id}（快照 {seq}）中进行区分大小写的字面搜索；只读，不请求模型。",
  "Searching…": "正在搜索…",
  "Search refused: {error}": "搜索被拒绝：{error}",
  "Type to search this scope.": "输入内容即可搜索此范围。",
  "Matches on this page: {count}": "本页匹配：{count}",
  "bytes {start}–{end}": "字节 {start}–{end}",
  "Continue search": "继续搜索",
  "↑↓ Navigate · Enter Open hit · Escape Close":
    "↑↓ 移动 · Enter 打开命中项 · Esc 关闭",
  "Search unavailable or invalid; no automatic retry.":
    "搜索不可用或无效；不会自动重试。",
  "Query must be 1–1024 UTF-8 bytes; it was not clipped.":
    "查询必须为 1–1024 个 UTF-8 字节；未做截断。",
  "No hits in this bounded window; search is not finished.":
    "此限定窗口中没有命中；搜索尚未完成。",
  "No hits in the final retained window. Coverage limits above still apply.":
    "最后一个保留窗口中也没有命中；上方的覆盖范围限制仍然适用。",
  "Task graph": "任务图",
  "Graph refused: {error}": "任务图被拒绝：{error}",
  "Reading graph…": "正在读取任务图…",
  "Validation in progress; not an empty graph.": "正在验证；并非空图。",
  "Find on displayed field page": "在当前字段页中查找",
  " (first 1000 visual highlights)": "（前 1000 处可视高亮）",
  "; this page only": "；仅限本页",
  "Previous match": "上一个匹配",
  "Next match": "下一个匹配",
  "Read refused: {error}; nothing was repaired.":
    "读取被拒绝：{error}；未修复任何内容。",
  "Snapshot selected; no data page yet.": "已选择快照；尚无数据页。",
  "Validating history; no data page yet.": "正在验证历史；尚无数据页。",
  "Previous page": "上一页",
  "Next page": "下一页",
  "End of snapshot (incomplete).": "快照已到末尾（不完整）。",
  "End of snapshot.": "快照已到末尾。",
  "Open run details": "打开运行详情",
  "Inspect graph and plan": "查看任务图与计划",
  "Search all pages in this scope": "搜索此范围内的所有分页",

  // Inspector, plan and review
  Inspector: "检查器",
  plan: "计划",
  checks: "检查",
  changes: "变更",
  review: "审阅",
  readonly: "只读",
  View: "视图",
  "Raw text / lines": "原始文本 / 行",
  "Safe Markdown": "安全 Markdown",
  "Observed diff": "观察到的 diff",
  "Wrap: on": "换行：开",
  "Wrap: off": "换行：关",
  "Zoom +": "放大 +",
  "Zoom −": "缩小 −",
  "A captured page, not the file's current content; full paging and copy are above.":
    "这是捕获的页面，不是文件当前的内容；完整分页和复制见上方。",
  "Page headings": "页面标题",
  "Select page line {line}": "选择页内第 {line} 行",
  "Selected page lines {start}–{end}": "已选页内第 {start}–{end} 行",
  "Clear selection": "清除选择",
  "Captured observations include changes that were already there; they do not attribute every change to Cadence.":
    "捕获的观察包含原本已有的改动，不会把每处变更都归于 Cadence。",
  "committed #{seq}": "已提交 #{seq}",
  "Inspect full {field}": "查看完整{field}",

  // Transcript and tools
  Command: "命令",
  Arguments: "参数",
  "Copy tool summary": "复制工具摘要",
  "Copy command": "复制命令",
  "Copy arguments": "复制参数",
  "Copy output": "复制输出",
  "Copy displayed text": "复制显示的文本",
  "Copy unavailable": "无法复制",
  "Copy message": "复制消息",
  "Message actions": "消息操作",
  "No path recorded": "未记录路径",
  "{added} lines added, {removed} removed":
    "新增 {added} 行，删除 {removed} 行",
  "Built from the call's recorded arguments. It is not compared with the file, so it is not proof of what the file holds.":
    "根据这次调用记录下来的参数生成，没有与文件比对，因此不能证明文件现在的内容。",
  "Error recorded: requested, not applied": "记录到错误：仅为请求内容，未应用",
  "Requested content": "请求写入的内容",
  "Requested change": "请求的修改",
  "No lines recorded.": "没有记录任何行。",
  "Replacement {index} of {count}: {removed} lines for {added}":
    "第 {index} 处替换（共 {count} 处）：{removed} 行换成 {added} 行",
  "Showing the first {shown} of {total} lines.":
    "仅显示前 {shown} 行，共 {total} 行。",
  "Show all lines": "显示全部行",
  "Open image: {name}": "放大查看图片：{name}",
  "Zoom out": "缩小",
  "Zoom in": "放大",
  "Actual size": "原始大小",
  "Fit to window": "适应窗口",
  "{state} message record, not execution outcome":
    "{state}消息记录，不代表执行结果",
  Collapse: "收起",
  "Inspect message": "查看消息",
  "Child {child} · message {message} · version {version}":
    "子运行 {child} · 消息 {message} · 版本 {version}",
  "Result of call {call}.": "对应调用：{call}。",
  "unassociated / orphan": "未关联 / 孤立",
  "No final text recorded; see the blocks below.":
    "没有记录最终文本；请查看下方的内容块。",
  "All message blocks, source limits and tool associations":
    "全部消息块、来源限制与工具关联",
  "Latest on loaded page": "跳到已加载页的最新处",
  "No messages on this page; more history remains.":
    "本页没有消息；还有更多历史。",
  "No messages on this page.": "本页没有消息。",
  "Error recorded": "已记录错误",
  "End recorded": "已记录结束",
  "Started; end not recorded": "已开始；未记录结束",
  "Start not recorded": "未记录开始",
  "Inspect recorded tool call": "查看已记录的工具调用",
  "Child {child} · call {call} · v{version}":
    "子运行 {child} · 调用 {call} · v{version}",
  "SDK tool observations are not native process launch/close or passing parent checks.":
    "SDK 工具观察不代表原生进程的启动/关闭，也不代表父级检查已通过。",
  "Source ID": "来源 ID",
  unavailable: "不可用",
  Declaration: "声明",
  "No declaration recorded; orphan result remains accessible":
    "未记录声明；孤立结果仍可访问",
  "Recorded tool end (not parsed from output)":
    "已记录的工具结束（非从输出解析）",
  "No end recorded in this snapshot.": "此快照中没有结束记录。",

  // Runs and sidebar
  "Recorded view": "历史视图",
  "Current view": "当前视图",
  Lifecycle: "生命周期",
  unsettled: "未结束",
  "Wait/block reason": "等待/阻塞原因",
  "none reported": "未报告",
  "Summary publication": "摘要发布",
  "Native / recording / parent settlement facts (independent of human review)":
    "原生 / 记录 / 父级结束事实（独立于人工审阅）",
  "No settlement recorded": "未记录结束信息",
  "Runs and assignments": "运行与子任务",
  "Toggle assignments": "展开/收起子任务",
  "{count} descendants": "{count} 个后代",
  " / failed child": " / 有失败的子运行",
  " / unknown child": " / 有未知的子运行",
  "Filter conversations…": "筛选对话…",
  "Clear filter": "清除筛选",
  "No listed conversation matches; pages not loaded are not searched.":
    "已列出的对话中没有匹配项；未加载的分页不在搜索范围内。",
  Today: "今天",
  Yesterday: "昨天",
  Earlier: "更早",
  Rename: "重命名",
  "Rename {title}": "重命名“{title}”",
  Archive: "归档",
  "Archive {title}": "归档“{title}”",
  Unarchive: "取消归档",
  "Unarchive {title}": "取消归档“{title}”",
  "Conversation name": "对话名称",
  "Empty: titled by its first message": "留空则以第一条消息作标题",
  "Save name": "保存名称",
  "Keep the current name": "保留现有名称",
  "A name can have at most {count} characters.": "名称最多 {count} 个字符。",
  "Renaming…": "正在重命名…",
  "Archiving…": "正在归档…",
  "Unarchiving…": "正在取消归档…",
  "The conversation was not renamed ({code}). Its name is unchanged.":
    "对话没有重命名（{code}），名称保持不变。",
  "The conversation was not archived ({code}). It stays in the history.":
    "对话没有归档（{code}），仍在历史对话中。",
  "The conversation was not unarchived ({code}). It stays archived.":
    "对话没有取消归档（{code}），仍处于归档状态。",
  "Rename outcome is unknown ({code}). The list shows the recorded name when it is read again; nothing is retried.":
    "重命名的结果未知（{code}）。重新读取列表后会显示已记录的名称；不会自动重试。",
  "Archive outcome is unknown ({code}). The lists show the recorded state when they are read again; nothing is retried.":
    "归档操作的结果未知（{code}）。重新读取列表后会显示已记录的状态；不会自动重试。",
  "Rename and archive need the execution service; it starts with your next Send.":
    "重命名和归档需要执行服务在运行；下次发送消息时会启动它。",
  "Renaming and archiving are unavailable on this connection.":
    "当前连接暂不能重命名或归档对话。",
  "Archived conversations": "已归档的对话",
  "Show archived": "查看已归档的对话",
  "Back to history": "返回历史对话",
  "Archiving hides a conversation from the history; its session file stays.":
    "归档只是不再把对话列在历史对话里；会话文件保持不变。",
  "Archived conversations could not be read; this is not an empty list.":
    "无法读取已归档的对话；这不代表列表为空。",
  "Reading archived conversations…": "正在读取已归档的对话…",
  "No archived conversations.": "没有已归档的对话。",
  Archived: "已归档",

  // Timeline
  "Ordered by commit, not wall time; replay only moves the view, and unknown timing is not reconstructed.":
    "按提交顺序排列，而非真实时间；回放只推进视图，未知的时间不会被重建。",
  "Timeline view unavailable; recorded events are unchanged.":
    "时间线视图不可用；已记录的事件不受影响。",
  "Main run": "主运行",
  input: "输入",
  model: "模型",
  "Committed #{seq}; {who}": "已提交 #{seq}；{who}",
  "recorded fact": "已记录事实",
  "Worker-local monotonic observations ({child}): {first}–{last} ms; not aligned to other workers.":
    "工作进程本地单调时钟观察（{child}）：{first}–{last} 毫秒；未与其他工作进程对齐。",
  "Main-run observation ({epoch}): {ms} ms; clock origin not established by this reader.":
    "主运行观察（{epoch}）：{ms} 毫秒；此读取器未确定时钟起点。",
  "{scope} — loaded committed page": "{scope}——已加载的提交页",
  "Committed sequence {seq}; page ordinal {ordinal}. Timing shown in raw facts only; clocks may not be comparable.":
    "提交序号 {seq}；页内序数 {ordinal}。时间只在原始事实中显示；各时钟可能无法比较。",

  // Recorded status words shown as labels
  task: "任务",
  run: "运行",
  child: "子运行",
  workspace: "工作区",
  message: "消息",
  tool: "工具",
  "final-text": "最终文本",
  "tool-args": "工具参数",
  "tool-update": "工具更新",
  "tool-result": "工具结果",
  check: "检查",
  user: "用户",
  assistant: "助手",
  "Attempts shown: {partial} partial · {blocked} blocked · {failed} failed":
    "当前显示的尝试：{partial} 项部分完成 · {blocked} 项受阻 · {failed} 项失败",
  "Partial or blocked assignments preserve work; they are not process failures or delivery approval.":
    "部分完成或受阻的任务保留已有成果，不代表进程故障，也不代表交付通过。",
  partial: "部分",
  final: "最终",
  observed: "已观察",
  create: "创建",
  start: "启动",
  research: "调研",
  diagnosis: "诊断",
  edit: "编辑",
  current: "最新",
  stale: "已过期",
  resync: "重新同步中",
  closed: "已关闭",
  "accepted-unallocated": "已接受未分配",
  active: "活动中",
  draining: "排空中",
  starting: "正在启动",
  queued: "排队中",
  preparing: "准备中",
  running: "运行中",
  closing: "收尾中",
  settled: "已结束",
  completed: "已完成",
  failed: "失败",
  superseded: "已被取代",
  rejected: "已拒绝",
  canceled: "已取消",
  timeout: "超时",
  unknown: "未知",
  blocked: "已阻塞",
  pending: "待定",
  published: "已发布",
  conflict: "冲突",
  uncertain: "不确定",
  accepted: "已接受",
  refused: "已拒绝",
  absent: "不存在",
  inconclusive: "无定论",
  "not-run": "未运行",
  passed: "已通过",
  complete: "完整",
  incomplete: "不完整",
  limited: "受限",
  binary: "二进制",
  "hidden-thinking": "隐藏的思考",
  "source-limit": "来源限制",
  "capture-limit": "捕获限制",
  gap: "缺口",
  unsupported: "不支持",
  capacity: "容量",
  dependency: "依赖",
  writer: "写入者",
  "parent-stopped": "父级已停止",
  "wait-expired": "等待超时",
  "handoff-overflow": "交接溢出",
  "stale-dependency": "依赖已过期",
  quarantine: "隔离",
  "incomplete-observation": "观察不完整",
  "unrun-checks": "有未运行的检查",
  "stale-checks": "有过期的检查",
  "failed-checks": "有失败的检查",
  "partial-results": "结果不完整",
  "recording-incomplete": "记录不完整",
  "legacy-context": "旧版上下文",
  Off: "关闭",
  Minimal: "最低",
  Low: "低",
  Medium: "中",
  High: "高",
  "Extra high": "极高",
  Max: "最大",
  "A reply or workflow is still running here; switch models after it finishes.":
    "此处有回复或工作流正在运行，结束后再切换模型。",
  "This model's credentials are unavailable; check auth.json or the provider's API key.":
    "此模型的凭据不可用，请检查 auth.json 或提供方的 API key。",
  "This model or thinking level is not supported.": "不支持此模型或思考级别。",
  "Choose a model": "选择模型",
  "Model: {model}": "模型：{model}",
  "Switch models after the current reply finishes.":
    "当前回复结束后才能切换模型。",
  "Last used model; it is used again when you send.":
    "上次使用的模型，发送时会再次启用。",
  "Choose a model; your message is sent right after.":
    "选择模型后会立即发送你的消息。",
  Models: "模型列表",
  "Reading models…": "正在读取模型…",
  "Credentials unavailable": "凭据不可用",
  "Not supported": "不支持",
  "No models are configured; add a provider to Pi's models.json or auth.json, then reopen the picker.":
    "还没有配置模型：请在 Pi 的 models.json 或 auth.json 中添加提供方，然后重新打开模型选择器。",
  "Thinking level: {level}": "思考级别：{level}",
  Thinking: "思考",
  "The model list could not be read ({code}).": "无法读取模型列表（{code}）。",
  "Read again": "重新读取",
  "The model was not changed ({code}).": "模型未切换（{code}）。",
  "Switching model…": "正在切换模型…",
  "Cadence mode is on. Click to exit on your next message.":
    "Cadence 模式已开启，点击后将在发送下一条消息时退出。",
  "Your next message turns on Cadence mode. Click to cancel.":
    "发送下一条消息时将开启 Cadence 模式，点击取消。",
  "Your next message exits Cadence mode and sends normally. Click to stay in Cadence.":
    "发送下一条消息时将退出 Cadence 并按普通对话发送，点击取消。",
  "Turn on Cadence mode on your next message: agree on a plan before implementation.":
    "在发送下一条消息时开启 Cadence 模式：先商定计划，再开始实施。",
  "Your next message turns on Cadence mode.":
    "发送下一条消息时将开启 Cadence 模式。",
  "Your next message exits Cadence mode and sends normally.":
    "发送下一条消息时将退出 Cadence 并按普通对话发送。",
  "Your next message exits Cadence mode.":
    "发送下一条消息时将退出 Cadence 模式。",
  "This approval phrase was entered before turning Cadence off; edit the message to send normally.":
    "该审批短语是在关闭 Cadence 前输入的；请修改后按普通消息发送。",
  "Remove the /cadence prefix to send as an ordinary message.":
    "消息以 /cadence 开头，发送时将进入 Cadence 模式；如需普通发送请先删除 /cadence 前缀。",
  "Edit the exit command to stay in Cadence mode.":
    "当前消息是退出指令，发送时将退出 Cadence 模式；如需保持开启请修改消息内容。",
  "The service is unavailable right now ({code}).":
    "服务暂时不可用（{code}）。",
  "Another operation is still in progress ({code}); try again when it finishes.":
    "另一项操作仍在进行（{code}），结束后再试。",
  "Model credentials are unavailable ({code}); check auth.json or the provider's API key.":
    "模型凭据不可用（{code}），请检查 auth.json 或提供方的 API key。",
  "A selected file was refused ({code}); nothing was changed. Run cadence doctor to see which file and field.":
    "所选文件被拒绝（{code}），未做任何修改。运行 cadence doctor 查看是哪个文件和字段。",
  "This is not supported here ({code}).": "此处不支持该操作（{code}）。",
  "A limit was reached ({code}).": "已达到上限（{code}）。",
  More: "更多",
  "Refresh status": "刷新状态",
  "Disconnect this page": "断开此页面",
  "Started work keeps running.": "已开始的工作会继续运行。",
  "No conversations yet.": "还没有对话。",
  "Cadence service": "Cadence 服务",
  "Version, restart and upgrade.": "版本、重启和升级。",
  "Reading the service…": "正在读取服务状态…",
  "Runs as {unit} ({scope} systemd service).":
    "以 {unit} 运行（{scope} 级 systemd 服务）。",
  "Cadence is not running as a systemd service here, so this page cannot restart or upgrade it. Use cadence server restart in a terminal.":
    "此处的 Cadence 不是以 systemd 服务运行的，页面无法重启或升级它。请在终端中运行 cadence server restart。",
  "Last request ({time}): {outcome}": "上次请求（{time}）：{outcome}",
  "Installation: npm global.": "安装方式：npm 全局安装。",
  "Installation: npm local.": "安装方式：npm 本地安装。",
  "Installation: Bun local.": "安装方式：Bun 本地安装。",
  "Installation: Bun global.": "安装方式：Bun 全局安装。",
  "Installation: Pi-managed (npm).": "安装方式：Pi 管理（npm）。",
  "Installation: Pi-managed (Bun).": "安装方式：Pi 管理（Bun）。",
  "Pi pins this package version; change its declaration before upgrading.":
    "Pi 固定了此包的版本；修改其包声明后才能升级。",
  "This account cannot write the installation; update it in a terminal.":
    "当前账户无法写入安装目录；请在终端中更新。",
  "The installation method is unknown; update it the way it was installed.":
    "无法识别安装方式；请按原来的安装方式更新。",
  Updates: "更新",
  "Update information is unavailable for this installation.":
    "无法获取此安装的更新信息。",
  "Check for updates": "检查更新",
  "Checking for updates…": "正在检查更新…",
  "Cadence {version} is the latest version.":
    "Cadence {version} 已是最新版本。",
  "{version} is deprecated on npm and is not offered.":
    "{version} 在 npm 上已弃用，不提供升级。",
  "{version} is available, but this account cannot write the installation; upgrade it in a terminal.":
    "{version} 可用，但当前账户无法写入安装目录；请在终端中升级。",
  "{version} is available, but this installation must be updated the way it was installed.":
    "{version} 可用，但当前安装需要按原来的安装方式手动更新。",
  "Upgrade to {version}": "升级到 {version}",
  "Stop work and upgrade to {version}": "停止运行中的工作并升级到 {version}",
  "Restart service": "重启服务",
  "Restart Cadence?": "重启 Cadence？",
  "The service stops in order and starts again.": "服务会有序停止并重新启动。",
  "Cadence downloads the update before it stops. After a successful upgrade, this page reloads automatically; unsent images must be attached again.":
    "Cadence 会先下载更新再停止服务。升级成功后页面会自动刷新；未发送的图片需要重新添加。",
  "{count} running workflows or conversations will be stopped.":
    "{count} 个正在运行的工作流或会话将被停止。",
  "Conversation {id}": "会话 {id}",
  Turn: "对话轮次",
  "Cadence could not confirm which work would stop.":
    "Cadence 无法确认将停止哪些工作。",
  "Stop them and continue": "停止它们并继续",
  "Restart now": "立即重启",
  "Stopping Cadence…": "正在停止 Cadence…",
  "Cadence is starting again…": "Cadence 正在重新启动…",
  "Downloading {to}, then stopping Cadence…":
    "正在下载 {to}，随后停止 Cadence…",
  "Waiting for Cadence {to} to reconnect automatically…":
    "正在等待 Cadence {to} 上线，页面会自动重连…",
  "This runs outside the service; closing or reloading the page does not stop it.":
    "此操作在服务之外运行：关闭或刷新页面不会中断它。",
  "Details in a terminal:": "在终端中查看详情：",
  "Reload page": "重新加载页面",
  "Could not confirm the result within {minutes} minutes.":
    "未能在 {minutes} 分钟内确认操作结果。",
  "The reported result does not match this request.":
    "服务报告的结果与本次请求不符。",
  "Cadence restarted.": "Cadence 已重启。",
  "Cadence {version} was already installed.": "Cadence {version} 已经安装。",
  "Cadence {version} is running.": "Cadence {version} 正在运行。",
  "Cadence {to} did not become ready; {version} was reinstalled.":
    "Cadence {to} 未能就绪，已重新安装 {version}。",
  "In progress…": "进行中…",
  "The restart did not finish: {reason}": "重启未完成：{reason}",
  "The upgrade did not finish: {reason}": "升级未完成：{reason}",
  "The release could not be downloaded; the service kept running.":
    "无法下载该版本；服务保持运行。",
  "The running service did not confirm its orderly stop.":
    "正在运行的服务没有确认有序停止。",
  "The package manager could not install the release.":
    "包管理器无法安装该版本。",
  "The new service did not become ready.": "新服务未能就绪。",
  "The service manager refused the operation.": "服务管理器拒绝了此操作。",
  "The job ended without reporting.": "任务在报告结果前结束。",
  "The service was not changed; this page stays connected.":
    "服务没有改动；此页面保持连接。",
  Close: "关闭",
  "Conversation tree": "对话树",
  "Messages appear here as a tree after you send one. Editing or continuing from an earlier message creates a new path, shared with /tree in Pi.":
    "发送第一条消息后，这里会展示对话树。编辑消息或从历史节点继续时会分叉出新路线，与终端 Pi 中的 /tree 同步。",
  "Only the newest messages are listed.": "只列出了最新的消息。",
  "Started in the terminal": "在终端中开始",
  "Started in the WebUI": "在 WebUI 中开始",
  "Conversation paths ({count})": "对话路线（{count}）",
  Tree: "对话树",
  Current: "当前",
  "Show the latest": "回到最新",
  "Filter messages…": "筛选消息…",
  "Refresh tree": "刷新对话树",
  "Viewing an earlier path, not the latest.":
    "正在查看历史路线，而非最新对话。",
  "No messages yet": "还没有消息",
  "No matching messages": "没有匹配的消息",
  "+{count} more": "+{count} 条",
  "Hide {count}": "收起 {count} 条",
  "Expand {count} more messages": "展开其余 {count} 条消息",
  "Collapse {count} messages": "收起 {count} 条消息",
  "Edit and resend: {text}": "编辑并重新发送：{text}",
  "Continue from here: {text}": "从这里继续：{text}",
  // The anchor: where the next message continues
  "Send the next message from the end of this turn. It starts a new path there; later turns stay on their own path and nothing is deleted.":
    "下一条消息接在这一轮结束的位置发送，并从那里分叉出一条新路线；后面的轮次留在原路线上，不会删除任何内容。",
  "Continue from here": "从这里继续",
  "Edit and resend": "编辑并重新发送",
  "Put this message back in the composer. Sending it starts a new path beside this one; nothing is deleted.":
    "把这条消息放回输入框。发送后会在这里分叉出一条新路线，不会删除任何内容。",
  "Conversation turn, not in the new message's context":
    "对话轮次，不会进入新消息的上下文",
  "Version {index} of {count}": "第 {index} 个版本，共 {count} 个",
  "Previous version": "上一个版本",
  "Next version": "下一个版本",
  "This message cannot be rewritten from here: the entry it continued is not known.":
    "无法从这里重写这条消息：不知道它接在哪一条记录之后。",
  "Part of the message could not be read back. Check the text and images before sending.":
    "这条消息有一部分没能读回来。发送前请检查文字和图片。",
  "That message could not be found in this conversation.":
    "在这段对话里找不到那条消息。",
  "Rewriting a message": "正在重写一条消息",
  "Continuing after an earlier turn": "接在较早的一轮之后继续",
  "Send starts a new path beside this message; it and the turns after it stay on the old path, outside the new context.":
    "发送后会在这里分叉出一条新路线；这条消息和之后的轮次留在原路线上，不进入新的上下文。",
  "Send starts a new path after that turn; the turns after it stay on the old path, outside the new context.":
    "发送后会在那一轮之后分叉出一条新路线；再往后的轮次留在原路线上，不进入新的上下文。",
  "Only the conversation is rewound: files on disk stay as they are.":
    "回退的只是对话，磁盘上的文件不会变。",
  "Reading the message's images…": "正在读取这条消息的图片…",
  "Attachments that were not kept are not attached again.":
    "没有保留下来的附件不会重新附上。",
  "Cancel and restore the draft that was here": "取消，并恢复原来的草稿",
  Cancel: "取消",
  "Viewing an earlier path, not the latest. A message sent now continues from the end of what is shown; the rest stays in the session.":
    "正在查看历史路线，而非最新对话。现在发送的消息会接在所显示内容的末尾，其余路线仍保留在会话中。",
  "From here on, the turns stay on their own path: the message being written will not have them in its context.":
    "从这里往下的轮次留在原路线上：正在写的这条消息的上下文里不会有它们。",
  // Question rail and composer
  "Questions in this conversation": "这段对话里的提问",
  "Message box height: automatic. Drag or use the arrow keys to set it.":
    "输入框高度：自动。拖动或用方向键可以调整。",
  "Message box height: fixed. Double-click or press Home for automatic.":
    "输入框高度：固定。双击或按 Home 键恢复自动。",
  Automatic: "自动",
  "{pixels} pixels": "{pixels} 像素",
  "Files to reference": "可引用的文件",
  "Files in the conversation folder": "对话文件夹里的文件",
  "Enter inserts the path · Esc closes": "回车插入路径 · Esc 关闭",
  "Session details": "会话详情",
  "Working folder": "工作目录",
  Status: "状态",
  Preferences: "偏好设置",
  "Close details": "关闭详情",
  "New conversation runs in this folder": "新会话将在这个目录中运行",
  "This Cadence conversation format is no longer supported ({code}); start a new conversation. Existing files are kept.":
    "此版本不再支持这类旧 Cadence 会话（{code}），请新建会话。原有文件会保留。",
  // File manager context menu, inline operations, upload and preview editing
  "New file": "新建文件",
  "New folder": "新建文件夹",
  "Upload files to this folder": "上传文件到此文件夹",
  Paste: "粘贴",
  Refresh: "刷新",
  "Open folder": "进入目录",
  "Open preview": "预览",
  Download: "下载",
  "Link folder path to chat": "链接文件夹路径到对话",
  "Reference path to chat": "引用路径到对话",
  Duplicate: "创建副本",
  Cut: "剪切",
  Copy: "复制",
  "Copy name": "复制名称",
  "Copy full path": "复制完整路径",
  "Copy relative path": "复制相对路径",
  Delete: "删除",
  Confirm: "确认",
  "Failed to list directory": "读取目录失败",
  "Failed to read file": "读取文件失败",
  "Copied to clipboard": "已复制到剪贴板",
  "Upload failed": "上传失败",
  "Upload of {name} failed: {error}": "上传 {name} 失败：{error}",
  "Folder created: {name}": "已新建文件夹：{name}",
  "File created: {name}": "已新建文件：{name}",
  "Create failed: {error}": "新建失败：{error}",
  "Invalid name": "名称不合法",
  "Renamed to {name}": "已重命名为：{name}",
  "Rename failed: {error}": "重命名失败：{error}",
  "Moved {name}": "已移动：{name}",
  "Copied {name}": "已复制：{name}",
  "Move failed: {error}": "移动失败：{error}",
  "Copy failed: {error}": "复制失败：{error}",
  "Operation failed": "操作失败",
  "Deleted {name}": "已删除：{name}",
  "Delete failed: {error}": "删除失败：{error}",
  "Saved {name}": "已保存：{name}",
  "Project folder:": "项目目录：",
  "Project folder": "项目目录",
  "Home folder:": "主目录：",
  "Hide hidden files": "隐藏以 . 开头的文件",
  "Show hidden files": "显示隐藏文件",
  "Search files…": "搜索文件…",
  "Current path": "当前路径",
  Uploaded: "已上传",
  "Folder name or path/to/folder": "文件夹名，或如 a/b/c",
  "File name or path/to/file": "文件名，或如 utils/date.ts",
  "No folder selected.": "尚未选择目录。",
  "Searching files…": "正在搜索文件…",
  "Too many matches; narrow the search.": "匹配结果过多，请缩小搜索范围。",
  "More actions for {path}": "{path} 的更多操作",
  "More actions": "更多操作",
  "Delete {name}": "删除 {name}",
  "This folder and all of its contents will be permanently deleted.":
    "该文件夹及其中的全部内容将被永久删除。",
  "This file will be permanently deleted.": "该文件将被永久删除。",
  "Deleting…": "正在删除…",
  "Save failed: {error}": "保存失败：{error}",
  "Save file": "保存文件",
  "Cancel editing": "取消编辑",
  "Done editing": "完成编辑",
  "Edit file": "编辑文件",
  Rendered: "渲染",
  Source: "源码",
  "Discard unsaved changes?": "放弃未保存的修改？",
  "Save or discard unsaved changes first.": "请先保存或放弃未保存的修改。",
  "Keep editing": "继续编辑",
  "File changed on disk.": "磁盘上的文件已更新。",
  "Reload from disk": "从磁盘重新加载",
  "Matching files across folders": "跨子目录匹配文件",
  "Composer commands": "输入框指令",
  "Cadence commands": "Cadence 指令",
  "Enter or Tab applies · Esc closes": "Enter 或 Tab 应用 · Esc 关闭",
  "Exit Cadence mode on your next message.": "下一条消息退出 Cadence 模式。",
  "Open current file: {path}": "打开当前文件：{path}",
  "Open current file on disk (not a historical snapshot)":
    "打开当前磁盘上的文件（非调用时快照）",
  "Files in tool requests ({count})": "本轮工具请求的文件（{count}）",
  "write ×{count}": "写入 ×{count}",
  "edit ×{count}": "编辑 ×{count}",
  "View change": "查看改动",
  "Find in this conversation": "在当前对话中查找",
  "Find in this conversation…": "在当前对话中查找…",
  Tools: "工具",
  "No matches": "无匹配结果",
  "Close search": "关闭查找",
  All: "全部",
  Actions: "操作",
  Conversations: "对话",
  Projects: "项目",
  Messages: "消息正文",
  "Command palette": "命令面板",
  "Search files in this folder…": "搜索当前目录文件…",
  "Search all conversation messages…": "搜索全部对话正文…",
  "Jump to conversation, project, file or command…":
    "跳转对话、项目、文件或命令…",
  "Type a file name or path fragment to search.":
    "输入文件名或路径片段进行搜索。",
  "Type text to search across conversations in this project.":
    "输入关键词搜索本项目中的全部对话正文。",
  "Search older conversations": "继续搜索更早的对话",
  "Search all messages": "搜索全部对话正文",
  "Switch theme": "切换主题",
  "Choose folder": "切换目录",
  "No wrap": "不折行",
  Wrap: "自动折行",
  "Compact height": "收起高度",
  "Full height": "展开全部",
  "Filter models…": "搜索模型…",
  Recent: "最近使用",
  "No matching models": "没有匹配的模型",
  "Export Markdown": "导出 Markdown",
  "Export conversation as Markdown": "将当前对话导出为 Markdown",
  "Export failed: {error}": "导出失败：{error}",
  Error: "错误",
  "Plan ready": "待审批",
  Choices: "待选择",
  "Desktop notifications": "后台桌面通知",
  "Notify when a background tab needs attention.":
    "后台标签页需要处理时发送桌面提醒。",
  "Off. Enable to alert when background work needs you.":
    "已关闭；开启后在后台任务待确认或完成时提醒。",
  "A plan is ready for your approval.": "方案已就绪，等待你的审批。",
  "Design choices are waiting for your input.": "设计选项正在等待你的选择。",
  "Background task finished.": "后台任务已完成。",
  Discard: "放弃修改",
  "Binary file ({size})": "二进制文件（{size}）",
  "This section could not be displayed.": "此区域暂时无法显示。",
  "Try again": "重试",
  "Enable syntax highlighting": "启用语法高亮",
  "Show {count} more lines": "再显示 {count} 行",
  "Keyboard shortcuts": "快捷键速查",
  "Focus message box": "聚焦输入框",
  "Drop images to attach": "松开以附加图片",
  "Reference line {line} in the chat": "在对话中引用第 {line} 行",
  "Conversation folder and checkout root:": "对话目录与检出根：",
  "Changed context: {fields}": "已变更上下文：{fields}",
  "Conversation folder": "对话目录",
  "Checkout root": "检出根",
  Branch: "分支",
  "Base commit": "基准提交",
  "Runtime policy": "运行策略",
  "Subagents in this run": "本次运行的子 Agent",
  "Search…": "搜索…",
  "No matching conversations.": "没有匹配的对话。",
  "Search all messages for “{query}”": "在全部对话正文中搜索“{query}”",
  "Jump to message": "跳到原消息",
  Outline: "目录",
  "Cut: {name}": "已剪切：{name}",
  "Copied: {name}": "已复制：{name}",
  "Paste here": "粘贴到此处",
  "Clear clipboard": "清除剪贴板",
  "Use this answer ({keys})": "采用这项回答（{keys}）",
  "Press {keys} to apply": "按 {keys} 采用",
  "Issues only ({count})": "仅看异常（{count}）",
  "Go to first issue": "跳到首个异常",
  "Regarding O{index}: ": "关于 O{index}：",
  "Discuss this": "讨论此项",
  "Close plan and keep chatting (Esc)": "收起计划并继续讨论（Esc）",
  "Exported conversation as Markdown": "已导出对话为 Markdown",
  "Latest messages · Replying": "最新消息 · 回复中",
  Global: "全局",
  "Editing & preview": "编辑与预览",
  "Decision cards": "决策卡片",
  "Rename file or folder": "重命名文件或文件夹",
  "Navigate files": "浏览文件列表",
  "Recall earlier messages": "召回历史输入",
  "Pick design option": "选择设计选项",
  "Switch design question": "切换设计问题",
  "Apply custom design answer": "采用自定义回答",
  "Close plan or pause choices": "收起计划或暂停选择",
  "Archived; restore it from Archived conversations.":
    "已归档，可在归档列表中找回。",
  "Filter archived conversations": "筛选已归档对话",
  "Filter archived…": "筛选已归档…",
  "No matching archived conversations.": "没有匹配的已归档对话。",
  "Collapse code": "收起代码",
  "Exported conversation as Markdown (some long content was truncated)":
    "已导出对话为 Markdown（部分超长内容已截断）",
  "Change thinking level": "切换思考强度",
  "Filters currently loaded steps": "仅筛选当前已加载的步骤",
  "Latest messages · New reply": "最新消息 · 有新回复",
  "Expand all steps": "展开全部步骤",
  "Collapse all steps": "收起全部步骤",
} satisfies Record<string, string>;
