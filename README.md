# New API History Guard

New API 请求处理插件，绑定到指定渠道，自动处理 `/v1/responses` 完整历史的轮数限制，并为缺少用户消息的长会话补充用户轮数。轮数按“模型动作 + 用户消息”合并计算。v0.4.0 **只裁剪旧的已完成轮次、保留原生工具结构，不再生成 JSON 引用块**，避免上游把会话判为缺少工具调用或纯聊天。不估算 token、不做摘要。

```text
Codex / Responses 客户端
  -> New API：指定渠道绑定 History Guard
  -> Sub2API：该渠道使用 Sub2API 生成的令牌
  -> Sub2API 内部上游
```

## 工作方式

**只处理真正的工具会话**：请求体带有非空 `tools` 定义，且 `input` 中包含 `function_call` 或 `custom_tool_call` 时才会处理；无 `tools` 定义或纯文本聊天一律原样放行。

轮数按“模型动作 + 用户消息”合并计算：连续 reasoning、assistant 消息及并行工具调用算一个模型动作，每条 user 消息算一轮，工具结果不算用户轮。默认不足 90 轮时原样通过。达到 90 轮后，直接从当前转发请求中移除已完成的最旧完整工具组/用户轮次（直到剩余不超过 `keep_actions` 个近期原生轮次，并保证总轮数低于 `max_turns`），`system` / `developer` 指令和未完成的当前工具组原样保留。**不会把旧历史打包成引用消息**，保留的工具调用和工具结果保持原生成对结构，减少 `max_turns` 同时把旧用户轮次一起归零。

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 实例开关 |
| `guard_turns` | `true` | 轮数处理开关，兼容旧配置 |
| `max_turns` | `100` | 最终总轮数必须小于此值（模型动作 + 用户消息） |
| `window_actions` | `84` | 触发裁剪的窗口轮数阈值（合并计数） |
| `keep_actions` | `6` | 至少保留的近期原生轮数（合并计数） |
| `supplement_user_turns` | `true` | 是否补充用户轮数 |
| `min_user_turns` | `2` | 用户轮数最低值（2–5） |

要求 `window_actions + keep_actions < max_turns`。默认 90 轮触发，给 100 轮上限留出余量。

只有所有工具结果均已返回的旧工具组会被移除；未完成并行工具组、未知类型、system/developer 指令保持原生。插件只改写当前转发请求，不修改客户端本地历史。

### 补充用户轮数

长会话可能几乎全是模型动作，上游却要求请求里至少有若干条 user 消息。`supplement_user_turns` 默认开启时，插件按模型动作计数：每累计 12 个完整模型动作，如果这一段里没有任何 user 消息，就在安全边界补 1 条自然的开发接续消息（如 `继续刚刚的修改，把剩下的部分改完`，不引入新任务）；补到 `min_user_turns` 为止，不会超过。12 个模型动作固定，不提供配置项。

冻结后活跃窗口可能不足 12 个模型动作（例如 90 轮模型历史只剩 6 个模型轮次），仅靠 12 轮边界会达不到最低值。此时插件只在冻结后的历史中，用最近的完整工具边界补足剩余最低值，绝不打断未完成的工具组；未触发冻结的短历史仍严格按 12 轮边界补。上限约束始终优先，不会为补用户轮数越过 `max_turns`。

触发裁剪后，活跃窗口可能不足 12 个模型动作，此时用最近的完整工具边界补足剩余最低值，绝不打断未完成的工具组；上限约束优先，不会为补用户轮数越过 `max_turns`。

**减少原生轮数不等于减少 token。** 插件不处理 30 万 token 上限，也不触发客户端 `/compact`。长任务的 token 压缩交给客户端自身的自动压缩。插件只改写当前转发请求，不修改 Codex 本地历史；每次仍需接收完整请求，长历史仍有解析和改写开销。

## 安装与升级

1. 从 [Releases](https://github.com/liyw0205/newapi-history-guard/releases) 下载 `plugin.js`，或使用仓库的 `dist/plugin.js`。
2. 在 New API 插件管理上传。它是**请求处理插件**，不是 type-61 供应商渠道插件。
3. 添加插件实例，选择 `liyw0205_history_guard`。不要开启全局作用域，分组和模型列表按需设置，默认留空。
4. 在目标 OpenAI 兼容渠道绑定这个实例。渠道地址填写 Sub2API 地址，密钥填写 Sub2API 令牌。
5. **关闭请求体透传**，避免通过渠道参数覆盖重新写入 `input`。客户端使用 New API 地址和令牌发送 Responses 完整历史。

v0.1.x / v0.2.x / v0.3.x 升级到 v0.4.0 保留插件 key、实例配置和渠道绑定，无需迁移。旧实例激活新版本后立即按新规则运行。

上传新版本不会自动替换当前活动版本，需要在版本列表选择 v0.4.0。New API 的“激活版本”操作会同时启用插件；若暂时保持禁用，只上传文件，稍后再激活。

一个指向 Sub2API 的 New API 渠道可覆盖该令牌允许访问的所有内部上游。插件不能看到 Sub2API 最终选中的账号；需要不同策略时，用不同 New API 渠道和实例分流。

适配 **New API v1.0.0-rc.52**，revision `04dfcbb7128982d78b63a2ecb15f6d20c7305f44`。旧版本不一定支持这些 hooks 和实例配置。

## 边界

- 只处理绑定渠道的 Responses 数组 `input` 完整历史。Chat Completions、Claude、Gemini、Realtime 和 `/responses/compact` 跳过。
- 有 `previous_response_id`、`conversation`、`generate:false`、表单或非数组 `input` 时跳过；服务端隐式历史不在本次请求内，无法安全重建。
- 若不可冻结的历史本身达到轮数上限，返回 `history.turns_unresolved`，不会静默删除指令、工具状态或附件。
- `egress` 只读检查最终请求；透传或参数覆盖恢复了超限历史时返回 `history.final_turns_exceeded`。
- 补充用户轮数优先在每 12 个完整模型动作的边界插入；触发裁剪后用最近的完整工具边界补足最低值。不足 12 个模型动作且未触发裁剪的短历史不会补充。`egress` 只校验总轮数上限，不校验 `min_user_turns`。
- 超过 510 个需复制的媒体字符串时拒绝改写，避免超过宿主 512 条 JSON Patch 操作限制。
- 不同上游可能采用不同轮数定义。合成测试和模拟转发不能证明第三方实际计数规则，也不保证任意长任务永不中断。
- 插件不打印历史或密钥；New API 的插件步骤日志可能包含变更内容，应按私密请求日志管理。

## 构建与测试

```sh
npm ci --ignore-scripts
npm run check
npm run fixtures
npm run fixtures:performance
```

Node.js 22+。成品为自包含同步 ESM，无运行时依赖；`dist/SHA256SUMS` 用于校验。测试使用合成历史，不调用付费上游。

对应宿主的原生 CLI 验证：

```sh
docker run --rm --network none -v "$PWD/dist:/fixture:ro" \
  --entrypoint /new-api calciumion/new-api@sha256:3015ce453f9a0cc1b4f332e145b5006a813f0b9a03e7c7573fde9a6ae528f015 \
  plugin lint /fixture/plugin.js
docker run --rm --network none -v "$PWD/dist:/fixture:ro" \
  --entrypoint /new-api calciumion/new-api@sha256:3015ce453f9a0cc1b4f332e145b5006a813f0b9a03e7c7573fde9a6ae528f015 \
  plugin test /fixture/plugin.js --fixture /fixture/fixtures.json
```

`dist/performance-fixtures.json` 可同样传给 `plugin test --fixture`：覆盖约 455 万字符的大文本直通，以及 1200 轮、约 456 万字符的真实冻结和最终检查。

`scripts/host-integration.mjs` 在空数据库隔离容器测试上传、实例保存、渠道绑定、图片补丁、旧配置失效和实际 relay 到模拟上游，还会连续转发 90 至 1200 轮历史并检查近期原生工具状态。脚本拒绝已初始化实例，会创建临时管理员、渠道和令牌。使用 localhost:18973、独立 `/data` tmpfs；模拟上游默认监听 Docker 网桥 172.17.0.1:18974，容器需添加 `host.docker.internal:host-gateway`。不要挂载生产数据。

## 许可

MIT。
