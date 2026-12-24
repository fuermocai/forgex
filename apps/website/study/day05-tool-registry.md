# Day 05 · Tool Registry

一句话：注册表只管**定义与校验**，不管权限、审批、超时、并发——那些都在 Dispatcher。这个边界是 ForgeX 安全模型的地基。

## 源码地图

`packages/tools/src/registry/tool-registry.ts`（155 行）、`packages/tools/src/index.ts`、`packages/tools/src/` 下的 `coding/`、`execution/`、`search/`、`browser/`、`lsp/`、`debug/`、`memory/`、`delegation/`。

## 链路

```text
createBuiltinTools(config) → RegisteredTool[]
  → new ToolRegistry(tools) / registerAll()
      register(tool)：
        ① 非空对象 ② 名称正则 /^[a-z][a-z0-9_]{1,63}$/
        ③ 不重复 ④ description 非空 ⑤ parameters 是 ZodType
        ⑥ timeoutMs > 0 ⑦ maxOutputBytes > 0
  → specs()：zodToJsonSchema(parameters) → OpenAI function 声明
  → subset(allowed)：构造只含白名单的新注册表（真正的强制约束）
  → parseInput(tool, raw)：safeParse → { ok, data } | { ok:false, issues }
```

设计意图（源码原文）：不在白名单里的工具**连 schema 都看不到**，模型不可能发起调用——这是强制约束，不是提示词请求自觉。

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 注册时静态校验 | 把配置错误提前到装配阶段 |
| 元数据（riskLevel/timeout/output 上限/getResourceAccess） | 让调度器无需认识具体工具 |
| `subset` 生成子注册表 | 白名单同时作用于"可见"和"可调用" |
| Zod 作为唯一参数真相 | Schema 与运行时校验共用一份定义 |
| 注册不可覆盖 | 重名直接抛错，避免插件静默替换核心工具 |
