# Day 08 · Skills

一句话：技能是**有边界的内容插件**——只加载 Markdown，不执行脚本、不扩权；名字和描述进工具目录，正文按需读取。

## 源码地图

`packages/core/src/agent/skills.ts`（607 行）、`apps/cli/src/runtime/skill-roots.ts`、`apps/cli/src/commands/skills.ts`（`forgex skills list|validate`）、`docs/SKILLS.md`。

## 链路

```text
skill-roots.ts 组装搜索根（project / user，各带 boundary）
  → discoverSkills(roots)
      ├─ realpath + boundary 校验（防止 root 外的 SKILL.md 混进来）
      ├─ 逐目录读 SKILL.md（≤64KB），YAML frontmatter + zod 校验
      ├─ 名称 /^[a-z0-9]+(-[a-z0-9]+)*$/，重名警告
      └─ 上限：单根 512 项、每根 128 个技能、全局 32 个
  → createLoadSkillTool(发现结果)
      ├─ 工具目录只暴露 name/description
      └─ 调用时读正文（≤256KB 输出）与 references/（深度≤8、≤64 个、单个≤64KB）
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 只读 Markdown | 无代码执行面，技能不能提权 |
| 元数据先入目录 | 模型先看到"有哪些能力"，再决定是否读正文 |
| 正文按需加载 | 避免把几十个技能塞进上下文 |
| 边界 + realpath | 防符号链接逃出根目录 |
| 显式资源上限 | 单文件/条目/数量全有硬上限，防 DoS |
| 内容视为不可信 | 技能正文可能含注入指令，读取后仍需遵守系统约束 |
