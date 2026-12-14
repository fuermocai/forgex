---
layout: home

hero:
  name: ForgeX
  text: Build with confidence. Execute with control.
  tagline: 开源的 Coding & DevOps Agent。模型负责决策，运行时负责执行、验证与边界。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/
    - theme: alt
      text: 查看源码
      link: https://github.com/fuermocai/forgex
    - theme: alt
      text: 下载
      link: https://github.com/fuermocai/forgex/releases

features:
  - title: Agent Runtime
    details: 独立的推理循环、工具调度与上下文管理。模型只负责决策，执行权始终留在运行时手里。
  - title: Task Harness
    details: 计划 → 步骤执行 → 确定性验收 → 质量门禁。任务中断后可诊断、核对并安全恢复。
  - title: Security & Sandbox
    details: 四档权限模式、逐次审批、工作区路径校验与平台沙箱。硬性拒绝不能被审批覆盖。
  - title: Multi-Agent
    details: 子 Agent 在独立 Git worktree 中工作，补丁需要人工审阅，不会自动合并回主工作区。
  - title: Rust Executor
    details: 原生执行器统一负责超时、进程树终止、输出限流与资源约束，是命令执行的底座。
  - title: Background Tasks
    details: 构建、测试、安装等长命令可转入后台，跨越多个推理轮次运行，结果通过事件回传。
---

<div class="fx-eyebrow">Open Source · MIT License</div>

<div class="fx-demo">
  <div class="fx-demo__bar">
    <span class="fx-demo__dot"></span>
    <span class="fx-demo__dot"></span>
    <span class="fx-demo__dot"></span>
    <span class="fx-demo__title">forgex — terminal</span>
  </div>
  <div class="fx-demo__body">
    <p class="fx-line"><span class="fx-prompt">$</span><span class="fx-cmd">npm install -g forgex-agent</span></p>
    <p class="fx-line"><span class="fx-ok">✓</span>added 1 package in 3s</p>
    <p class="fx-line fx-gap"><span class="fx-prompt">❯</span><span class="fx-cmd">forgex run "实现并验证登录功能"</span></p>
    <p class="fx-line fx-dim">◇ 分析工作区与现有认证代码</p>
    <p class="fx-line fx-dim">◇ 生成计划 · 3 个步骤</p>
    <p class="fx-line"><span class="fx-ok">✓</span>步骤 1/3 · 实现登录接口</p>
    <p class="fx-line"><span class="fx-ok">✓</span>步骤 2/3 · 补充单元测试</p>
    <p class="fx-line"><span class="fx-ok">✓</span>步骤 3/3 · 类型检查通过</p>
    <p class="fx-line"><span class="fx-ok">✓</span>质量门禁通过 · 任务 completed</p>
    <p class="fx-line fx-gap"><span class="fx-prompt">❯</span><span class="fx-caret">▌</span></p>
  </div>
</div>

<div class="fx-note" style="max-width:760px;margin:24px auto 0">
终端内容为产品演示示意，并非实际运行记录。已完成的步骤、门禁结论与退出码以运行时的真实事件流为准。
</div>

## 为什么不是又一个聊天壳

大多数 Agent 产品的差异在提示词，ForgeX 的差异在**执行边界**。模型可以随意提议，但能不能执行、在哪执行、执行后算不算完成，由运行时决定：

- **工具调用只有一条通路**：参数解析 → Zod 校验 → 策略判定 → 审批 → 执行 → 输出限流 → 审计，任何工具都无法绕过。
- **完成不等于"模型说完成"**：步骤验收与生产质量门禁是确定性检查，`unverified` 不会被标记为 `completed`。
- **失败可以修复，但必须显式开启**：门禁失败后最多修复一次并重跑一次；权限拒绝、取消、超时与结果未知的情况一律不修复。
- **副作用未知时先核对**：中断或崩溃后，外部副作用状态未知的步骤必须先人工 `reconcile`，不做自动重试。

[:arrow_right: 了解运行时架构](/architecture/)　　[:arrow_right: 了解安全模型](/security/)

## 适合谁

| 场景 | ForgeX 提供什么 |
| --- | --- |
| 在本地仓库里完成可交付改动 | 计划、执行、验收、门禁与 worktree 隔离 |
| 需要审计每一次工具调用 | 结构化事件流 + 审计日志 + 权限模式 |
| 长命令不想阻塞对话 | 后台任务、日志落盘与分页读取 |
| 团队要求可控的自动化 | 只读模式、计划模式、审批钩子、沙箱能力探测 |

## 从这里开始

<div class="fx-note">
<strong>安装</strong>：<code>npm install -g forgex-agent</code>（需要 Node.js 22+）<br />
<strong>配置模型</strong>：<code>forgex connect</code><br />
<strong>第一个任务</strong>：<code>forgex run "修复并验证登录问题"</code>
</div>

更多细节见 [安装与快速开始](/guide/) 与 [CLI 与 TUI](/cli/)。
