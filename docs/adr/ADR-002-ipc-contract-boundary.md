# ADR-002：IPC 输入契约与 preload 类型边界

- 日期：2026-09-24
- 状态：已采纳并实施最小切片（B1）

## 背景

IPC 参数 schema 在 handler、preload 和 renderer 间重复维护；通道字符串与事件载荷缺少端到端类型检查。一次性迁移所有域会扩大行为回归范围。

## 决策

按业务域共享 Zod 输入契约与 TypeScript 载荷类型，从 document CRUD 和 chat:stream 试点。preload 只暴露具名 API，保留现有 channel 名、请求形状、响应格式和取消订阅语义；其余域按需迁移。

## 兼容代价

每新增一个域需维护契约和类型声明；renderer 仍是渐进受检，不能宣称整个 renderer 已类型安全。wire shape 有意保持不变。

## 回退

可逐域恢复旧 handler facade；保持 channel 与序列化格式不变，不能同时运行两条写路径。契约纯类型回退不触碰持久化数据。