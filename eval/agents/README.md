# 本地 ForgeX / Codex Agent Benchmark

## 先运行离线自检（不会调用模型）

建议 Linux 或 WSL2，Node >=22.13、Git、pnpm 和 Codex CLI 已安装。使用完整 Git clone（数据集读取固定历史提交，不读取当前未提交文件）。

~~~bash
pnpm install --frozen-lockfile
pnpm build
pnpm eval:benchmark:selftest
pnpm eval:benchmark --list
pnpm eval:benchmark --dry-run
~~~

## 扩展真实源码集（独立版本）

默认 `--suite core` 仍为原六题 forgex-source-v2，历史成绩口径不变。新增 `--suite extended`（forgex-source-extended-v1）两道多文件题：FX07 Unicode 文本/Token 双模块，FX08 日志聚合与堆栈解析真实跨模块集成。两题均从原固定 Git 提交提取源码，FX08 的只读 .js 转发文件仅适配 Node TS strip-types，不修改原源码。独立验收要求每个指定目标都发生变更、非目标文件不变且无新增工作区文件（排除 .git 元数据），并通过独立测试。仍是可复现的源码切片，而非全量仓库 checkout/build 或 SWE-bench；不代表对抗恶意 Agent 的沙箱。

~~~bash
pnpm eval:benchmark --list --suite all
pnpm eval:benchmark --dry-run --suite extended
pnpm eval:benchmark --live --suite extended --agents forgex --execution plan --repeat 1
~~~

`--suite all` 使用独立 combined 版本标签，勿直接和旧六题平均值比较。CLI --repair 为独立显式变量，建议先测原六题对照，再测试扩展集；多目标计划不进入新的单文件末尾修复。

## 全仓库上下文评测（单独 opt-in）

`--suite repo`（forgex-repository-v1）新增 RX01：在固定历史提交的完整 tracked-file 工作区中调查真实 redaction/serialization 缺陷，要求保留调用方契约。Runner 使用 Git blob 原始字节构造完整源码树（不复制当前未提交文件、Git 历史、全局凭据或 node_modules），初始化临时 Git 基线；保留原 package.json，添加一个只读公开回归脚本。独立验收比较全部非目标文件的字节并拒绝额外文件，再运行隐藏测试。该入口不安装依赖、不执行整仓构建，也不复刻文件执行权限；适用于无需第三方运行时依赖的首个仓库级问题。仍不是 SWE-bench，也不是恶意代码沙箱。完整 monorepo 构建/测试需后续独立引入依赖缓存与环境隔离。

~~~bash
pnpm eval:benchmark --dry-run --suite repo
pnpm eval:benchmark --live --suite repo --agents forgex --execution plan --repeat 1
~~~

`--suite all` 仍只包含原六题与扩展两题，不混入全仓库指标。

## 使用 ChatGPT 计划额度

分别使用两个客户端各自的登录流程。不要把 Codex token 当作 API key；Runner 不读取、复制或上传 token。ForgeX 读取已有全局配置中的 ChatGPT 模型名称（如需自定义路径，传 --forgex-config），使用自己的授权 Provider；Codex 使用官方 CLI 登录状态。默认模式要求 ChatGPT 登录；ForgeX 也可显式选择下文的 API Key 模式。订阅用量有额度限制。

~~~bash
codex login
codex login status
node apps/cli/dist/main.js auth login
node apps/cli/dist/main.js auth status

# 先跑两题、每题每个 Agent 一次，共 4 次真实任务。
pnpm eval:benchmark --live --only FX01,FX02

# 六题，每题每个 Agent 一次，共 12 次真实任务。
pnpm eval:benchmark --live

# 只测 ForgeX，或显式设置两个客户端均可使用的同一个模型名称。
pnpm eval:benchmark --live --agents forgex --only FX01
pnpm eval:benchmark --live --only FX01 --model <双方均支持的模型名称>
~~~

默认顺序执行、每次最多 8 分钟；可通过 --timeout-minutes 1..20、--repeat 1..5、--concurrency 1..2 调整。concurrency=2 只允许同一题两个不同 Agent 并行，避免多个 ForgeX 进程并发刷新同一份登录凭据。--codex-model 可以单独指定 Codex 模型；未指定时使用 Codex 自己的配置，报告不会猜测实际模型。两个客户端的推理强度、缓存策略、工具和安全策略仍可能不同，结果是端到端产品对比，不是严格隔离模型变量的实验。

报告位于 eval/results/agent-benchmark/<时间>/report.json 和 report.md（或 --out 指定目录）。每完成一题就写入，Ctrl+C 或检测到认证/额度问题时停止后续任务。部分结果仍可读取。退出码 0 代表全部独立验收通过，1 代表至少一个失败或提前停止，2 代表配置/数据集错误，130 代表 Ctrl+C。没有任何自动购买额度或重试限额的逻辑。

## 使用 API Key（只评测 ForgeX）

不需要登录 ForgeX 或 Codex。通过独立环境变量传入 Key，不使用命令行参数、配置文件、GitHub 或报告存储 Key。默认 API 协议是 OpenAI-compatible Chat Completions；也支持 --protocol anthropic-messages。请选择供应商实际支持相应协议的模型。

~~~bash
# Bash: 隐藏输入，避免把 Key 写入 shell 历史
read -rsp 'API Key: ' FORGEX_BENCH_API_KEY; echo
export FORGEX_BENCH_API_KEY

# OpenAI-compatible：替换模型名，第三方供应商需指定真实 base URL
pnpm eval:benchmark --live --auth api-key --agents forgex --base-url https://api.openai.com/v1 --model YOUR_MODEL --only FX01 --max-tokens 50000
unset FORGEX_BENCH_API_KEY
~~~

DeepSeek 官方 Chat Completions 端点（api.deepseek.com）在此 Benchmark 显式禁用 thinking，避免未支持的 reasoning_content 工具回传与 4096 输出预算冲突；报告记录此模式，不能将结果视为思考模式成绩。失败计划也记录实际返回的模型用量与有限诊断。

API Key 模式默认只运行 ForgeX；不能与 Codex 混跑或回退至订阅授权。默认每题最大任务预算 150000 Token，建议首轮用 --max-tokens 50000；该预算是 Agent 内部累计用量检查，不是供应商账单的硬上限。--context-window / --max-output-tokens 可调整模型上下文/输出上限。API 模式启动独立临时 HOME，避免全局凭据覆盖；独立验收进程不继承 Key。Agent 进程本身必须持有 Key，所以仍请使用低权限可丢弃环境、限额 Key，不能把 trusted 工作区当作安全沙箱。

## CLI 编译产物预检

更新代码后如果出现 exitCode=2、status=unknown、无模型请求或工具调用，先执行 pnpm exec tsc -b tsconfig.build.json --force，再执行 node apps/cli/dist/main.js --help 确认包含 --execution plan|fast。Runner 启动前会检查实际 dist 的帮助，不会使用真实模型进行预检。启动失败报告仅保留识别出的错误分类，不保存原始 stderr。

## A/B 比较轻量执行与完整规划

数据集仍为 forgex-source-v2，默认 --execution plan 保留原始流程。--execution fast 显式选择单步 Coding Agent Loop，复用任务存储、审批、工具策略、步骤验证与 Quality Gate；不支持与 --resume / --workflow / --requirements / --plan 一起启用。不会自动从完整规划切换，也不会在失败后自动重复消耗额度。

使用相同模型、预算、数据集分别运行 --execution plan 和 --execution fast，结果报告带执行模式。新增离线 FAST01–FAST03 场景覆盖正常交付、假成功被质量门禁拦截以及请求前预算不足（无需真实 API Key）。新增逐次模型响应数值统计 modelUsageTrace；只有可与任务总量及调用次数对账时才汇总输入/输出/缓存 Token，无法对账记 null。预算检查在主 Agent 请求前估算输入（含工具 schema）并按剩余空间限制输出；不是并发预留或供应商账单硬限制。

## Context profile A/B

--execution fast --context-profile compact 显式开启模型请求层优化：去掉不可用 Hashline 工具的行哈希；相同路径、范围、内容和文件尺寸的完整重复读取只引用仍在本次请求中的前文；大 edit_file diff 使用带标记的预览。每次读取仍真实执行，原始结果、审计、验收证据不变。请求前估算按本轮供应商真实输入用量高水位校准；不保证账单硬上限。ContextManager 先按投影后的请求估算窗口用量，避免未精简的历史导致不必要的截断；实际输入用量的校准系数也参与窗口判断。每次模型响应记录 requestContext 分项本地估算（system/user/assistant/toolResults/toolSchemas 等），不是供应商精确分项。standard 默认不变。数据集和测试完全相同。

## Compact 执行收敛控制

compact 增加写入前验收预算余量估算（预留约两次当前输入规模的请求 + 1024 Token），预算不足则在执行整批工具前拒绝。配置 verification.commands 中 name=tests 的前台、工作区根目录、完全匹配 program/args、未截断、完成且 exitCode=0 的调用才记录 checkpoint；只记录观测修改序号和文件哈希指纹，并非可还原源码快照。后续写入或非匹配命令使该证据失效。连续两个观察版本通过同一配置验收后，继续无新失败证据的写入被阻止；实际前台非零退出码可重新打开修改机会。模型会收到明确的测试结果提示，仍须满足全部需求；不会自动标记成功、跳过最终 Quality Gate、恢复文件或重跑模型。报告新增 convergenceTrace，以及独立验收 failureKind（固定错误类型，不含原始 stderr 或隐藏断言）。预算估算不是计费硬上限。

## Compact Plan：收敛与多步骤预算

保留 standard 基线；仅显式 compact 且编译成已配置末尾测试的本地计划启用。每步基于尚未完成的本地模型步骤预留 soft admission headroom（后续 modify 12k、read 4k，总计不超过当时剩余预算的 45%），实际请求始终计入共享账本，未使用额度可在后续步骤使用；估算不是硬分账，也不能保证前一步失败后仍能继续。末尾测试仍是确定性步骤。

源码修改前若存在已完成前序步骤的完整目标文件读取和哈希，Runtime 经原 Dispatcher 再读取、比较哈希，只有完整且不超过 12 KiB 的相同快照才直接作为初始证据交给模型；不是文件缓存或跳过权限检查。后续写入后此证据仅是历史基线，不复用过期 hashline。报告记录 initialSourceRequested、initialSourceUsed（实际命中）和 stepAdmissionReserve。

最后一个源码修改步骤在所有前序步骤正常完成后，对明确源码验收目标且所有已观察写操作均匹配对应目标的单次确认成功 edit_file / edit_file_hashline 新修订，通常最多自动运行两次配置测试，连续两次确认失败后允许对新的内容哈希追加一次检查，沿用 Dispatcher/审批/审计/预算，不给模型 run_command 权限。真实失败/通过结果作为工具响应的 model-only 提示；通过仍需模型正常结束并经过原末尾测试和最终 Quality Gate。不因测试通过强制结束或限制合法后续修改，未知执行结果不继续。仅用于可重复运行的显式配置测试，额外测试会增加执行时间。报告 convergenceTrace 保留检查点。新增 FAST19/20；此模式实际降耗待评测。

## Plan 末尾测试单次修复（显式 opt-in）

`--execution plan --repair` 在已编译、单一明确源码目标、前序步骤正常完成的计划中，末尾配置测试真实非零退出且有未截断失败摘要、剩余预算充足时，允许一次独立历史的源码修复回合。只开放原步骤允许的精确编辑及读取工具，Dispatcher 额外校验写入路径为已批准目标（仍走正常权限、审批、审计）。修复必须正常结束且有安全修改证据，才重跑原配置测试一次；最终 Quality Gate 仍必需。超时、取消、未知副作用、测试篡改尝试和预算停止不恢复完成。默认不开启；非 scoped plan 沿用已有 --repair 行为。新增 FAST17/18，Benchmark 支持 --repair 并记录是否启用。

## 单文件批量精确编辑

compact 本地计划的 convergenceTrace 可包含 review_ready、review_pending、review_continue、review_blocked、review_invalid，分别代表核对时模型报告本步就绪、交给末尾测试复验、要求继续、报告阻塞、回复缺少明确结论。只记录决策和对应版本计数。review_ready 不能代替独立验收。预算中断或截断可能没有核对决策，请同时检查 terminationReason、stepTrace 与 gateVerdict。

保留既有 edit_file 名称与 oldText/newText/replaceAll 参数，新增互斥的 edits:[{oldText,newText},...] 批量模式。一次最多 32 项、512 KiB 编辑文本，同一文件 2 MiB 上限。所有 oldText 均对同一原始快照唯一匹配（含重叠出现检查），编辑区间不能重叠、不能依赖前一项写入；全部验证后统一生成 diff 并原子写入，失败前不写入任何项。保留原有路径校验、工具权限、审批、审计和验收；写入前重新读取检测外部变更，不能保证跨进程 CAS。写入后无法确认内容时报告未知副作用，不自动重试。原有单处调用兼容，不扩展工具白名单。Plan、Fast、Repair 只要原先授权 edit_file 即可使用批量能力。FAST16 验证两处修改一次调用、仍需正常模型结束和真实测试通过；报告 stepTrace.tools[].batchEditCount 记录成功批量编辑的项数，不保存原文或新文本。真实模型是否主动使用批量模式及降耗效果尚未验证。

## Plan：诊断门禁与源码版本投影

撤销 token admission 停止后自动提升 file_changed 步骤为完成的行为：配置测试通过并不能证明所有需求完成。未正常结束的源码步骤仍失败，仅可按既有安全规则运行诊断门禁；报告保留 admissionStopped 和 terminationReason（旧报告的 evidenceRecovered 字段兼容，Plan 不再产生该状态）。已正常完成的源码步骤仍可进入确定性测试和最终 Quality Gate，不改 Repair 模式及真实评测。

对符合本地编码计划契约、已隔离历史的源码步骤，standard 和 compact 都启用 model-only source history projection。保留不同的原始完整基线（去掉其过期锚点）、最新完整读取、没有被覆盖的局部读取；只压缩有后续完整读取或相同完整范围证据的旧快照，保留最新显式 hashline 锚点，不引用同一批并发工具中未证明先后关系的结果，不改工具执行、审计、权限或原始消息。请求准入按投影后估算并校准，报告 projectedSavings 为本地估算而非实际账单差额。只读步骤提示简短总结，不自动跳过模型确认。新增离线 FAST13/14 反例与 FAST15 投影验证。无法保证公开测试覆盖全部用户要求；真实模型降耗和成功率须再次评测。

## Plan Compiler：计划规范化

在 DAG 校验之后、计划持久化和用户确认之前规范化。只绑定末尾纯测试步骤：已有规范格式、简单明确匹配配置 argv 的自然描述、或有用户明确测试命令支持的单纯测试引用。补齐所有前序步骤依赖，不删除任何步骤，不执行模型提供的命令字符串。无法确认意图时保留原步骤；局部源码步骤的上下文隔离不再取决于末尾测试绑定是否成功。工作流、恢复、非本地计划继续原路径。报告 planCompilation 记录绑定/回退原因、隔离开关、确定性步骤 ID、补充依赖数量。另修复 edit_file 单次替换中 JS `$&` 等替换元字符被解释的缺陷。

## Plan 路径：局部步骤上下文与确定性测试

普通 Plan 模式且 verification.auto=false、只有一个显式配置 tests 命令时，Planner 可声明末尾的 configured:tests 步骤，描述必须精确匹配配置中的 argv、只允许 run_command，并依赖所有前序步骤。前序仅允许本地编码工具和常规文件验收。符合此契约时，前序每步使用独立模型历史，传入原始需求及已完成步骤的有限文件证据（路径、范围、哈希、是否修改；不复制旧源码、模型自述或完整日志），仍在原会话保留审计记录。最后测试从配置读取 argv，经正常 Dispatcher 执行及验证；不请求模型，仍需最终 Quality Gate。未匹配的计划、任意命令、工作流、恢复场景不改变原执行方式。报告 stepTrace 新增 executionMode、isolatedHistory。此机制不代表全部多步骤任务已支持上下文隔离，也不改变独立评测。

## 修复回合与分页验收

Repair Path 首轮预留剩余总 Token 的 30%（最多 30000），仅限制模型请求 admission，不新增额度；实际使用仍计入共享总预算，模型实际用量可能超过预估。由 Runtime 执行配置测试的路径不再为额外模型验证请求预留两轮 Token。失败后最多一次隔离历史的受限修复，仍保留同一权限、工作区、审计及会话记录；输入为原始需求、结构化失败证据及重新读取的当前源码。若修复安全停止且有可靠修改证据，可重跑一次门禁。read_file 完整请求页即使还有后续行也可作为通用步骤执行证据，实际工具输出截断以及完整文件/命令验收仍保持严格判定。报告区分最终 failure、terminationReason、recovered、repairAdmissionReserve。不修改评测题目或独立验收。

## 稳定性调整

默认 plan/standard 不变。精确编辑优先；Hashline 为备用工具，保留明确的 line/hash 对和最新源码，不再压缩为索引数组。ProgressDetector 仅在工具真实返回新的文件范围/内容或新修改版本时重置停滞历史，已见版本保留（最多 256 个），硬预算不变。显式配置测试且本地编辑安全停止时，可执行确定性门禁：未完成多步骤计划只记录诊断，仍为失败；单步 repair 可根据新门禁结果完成或在安全资格及预算内反馈一次，原失败步骤仍记录。权限拒绝、命令执行、未知/取消/超时副作用、非已知编辑失败、无成功修改、恢复场景或耗尽预算禁止此恢复通路。报告新增 safeStopGateMode。未验证真实模型收益。

## Repair Path 与路由改进

--execution repair 要求 verification.auto=false 且显式配置 tests 命令。Runtime 负责首次确定性门禁，若符合原有安全修复资格，则只反馈一次失败证据，允许读/精确编辑/Hashline 等受限工具，不向模型开放 run_command、write_file；有真实成功修改且无未知副作用才重跑门禁。失败、超时、拒绝等沿用原有阻断策略。auto 对明确的局部源码修改且有上述配置时选择 repair，否则局部修改走 fast、宽泛或不明确任务走 plan。参考性测试命令及明确禁止修改的独立行不计入目标；路由是启发式，不是路径级权限控制。auto 可能隐含一次测试重跑；不适合有不可重复副作用的验证脚本。plan 也允许 compact，仅本地编码工具白名单步骤生效；特殊模式保持 standard。报告新增 routeReason、selectedContextProfile、routeCounts 和 repair 次数。不改变数据集或独立验收。

## Coding 编辑与自动路由

--execution auto 使用保守本地规则：只有明确单个源码路径、局部修改意图、无复杂任务信号时选择 fast；其余使用 plan，不新增模型分类请求、不自动重跑。auto + compact 在普通 plan 的本地编码步骤中也生效。报告记录 selectedExecution（若 CLI 未输出计划则为 null）。Fast Path 开放 edit_file_hashline；支持每行哈希校验的连续范围替换，过期锚点整批拒绝，不模糊写入。compact 在 Hashline 可用时保留明确的行号与哈希映射。exact replace 失败提供最多五个候选行号；不会自动修改。coding 专用提示词仅用于默认系统提示、显式 compact 且受限工具的非计划模式；宿主自定义提示词和后缀保留。现有安全策略不变。独立 apply_patch 工具与跨路径自动升级尚未实现。

## 数据集与判分

forgex-source-v2 保留原始固定源码及独立验收条件，给两种 Agent 同样的显式目标文件路径和公开测试命令，不提供修复答案。与 v1 成绩区分。新增 stepTrace（每步工具白名单、验证类型、最近工具的成功/截断/错误码/有限错误说明），不保存原始工具输出。

首批 6 题来自 ForgeX 真实历史源码（固定提交 8d3e59bacbbd502dbf22aa93a6c4f285cbb11471），是小型真实源码切片任务，不是完整仓库、历史 PR 复现集或 SWE-bench 成绩。包括 UTF-8 截断、会话通知、EventBus、Windows 堆栈、CJK token 估算和 Unicode ellipsis。题目包含明确新需求或可复现问题，不宣称全部是已记录的生产事故。

每个 Agent/题目/重复轮次从相同 Git blob 创建新的临时 Git 仓库，源码路径保留；公开测试与独立验收用例不同。先验证原始版本必须出现预期的断言失败，再启动 Agent。Agent 退出后，在单独子进程运行独立验收脚本，同时检查公开测试和其他初始文件未被篡改、目标源码确实改动。脚本在 Agent 退出后写入独立目录，不作为任务输入；由于题库本身在评测器仓库中，这不是防恶意 Agent 的秘密测试隔离系统。

Pass@1 = 每题首次尝试的独立验收成功率；solvedNonCompleted 统计独立验收成功但 ForgeX 未报告 completed 的次数（不必然是误报，可能是预算耗尽）；budgetOverruns 统计已记录用量超过任务 Token 阈值的次数；budgetExceeded 仅在步骤明确记录预算异常时为 true。另记录各轮实际 solved 数、平均运行时间、Token（缺失记 N/A）、Token 覆盖率、工具调用次数和失败分类。ForgeX 的 completed 但独立验收失败计 falseCompleted；Codex turn.completed 只代表结束，不等同于声明成功，因此单列 finishedUnsolved。两个客户端的 token 统计口径和工具计数口径并不完全一致，报告也不将 token 换算成订阅额度。报告不保存原始模型响应、命令输出、源码差异或凭证。

## 安全与限制

- 仅评测可信源码和自有仓库，推荐在可丢弃 VM/低权限专用用户中运行；不要在生产服务器、带生产 SSH Key/云凭据的账号下运行。
- ForgeX 使用 trusted 模式、工作区路径校验及无交互审批，**不保证 OS 级命令隔离**；Codex 使用 workspace-write。临时 Git 仓库不是安全沙箱。独立验收会执行修改后的源码；验收进程减少继承的环境变量并使用临时 HOME，但不是 OS 沙箱。
- Windows 目前要求原生 codex.exe 在 PATH 中，npm .cmd shim 不在本版本支持范围内；优先使用 Linux/WSL。订阅模式下两个客户端必须在当前账号和平台支持 ChatGPT 计划授权；API Key 模式仅支持 ForgeX，不绕过平台限制。
- 初版只提供本地真实源码切片集，暂未提供全仓库 SWE-bench 适配、完整容器沙箱、自动恢复中断任务、严格同模型/同推理强度控制或实际账单数据。
- 离线 CI 仅运行 selftest / dry-run，不调用真实模型；真实评测由维护者在本地显式运行。
