# New API History Guard

New API 请求处理插件，绑定到指定渠道。**让本地 Codex 在同一个原会话内持续开发，不撞上游 100 轮 / 250K 输入上限**：v0.5.0 按原始未裁剪历史把会话切成确定性的“代次（epoch）”，每满 `session_turns`（默认 85）个模型动作或估算输入超过 `session_token_limit`（默认 200K tokens）自动轮换上游会话标识（`prompt_cache_key`、`Session-Id` 请求头），同时只把当前代次的原生工具轮次发给上游；本地客户端的完整历史与 `codex resume` 完全不变。

```text
Codex / Responses 客户端
  -> New API：指定渠道绑定 History Guard
  -> Sub2API：该渠道使用 Sub2API 生成的令牌
  -> Sub2API 内部上游
```

## 工作方式

**只处理真正的工具会话**：请求体带有非空 `tools` 定义，且 `input` 中包含 `function_call` 或 `custom_tool_call` 时才会处理；无 `tools` 定义或纯文本聊天一律原样放行。

轮数按“模型动作 + 用户消息”合并计算：连续 reasoning、assistant 消息及并行工具调用算一个模型动作，每条 user 消息算一轮，工具结果不算用户轮。

### 上游会话标识轮换（本地不换会话）

- **代次计算无状态**：把完整闭合工具段按顺序累加，模型动作超过 `session_turns` 或估算 token 超过 `session_token_limit` 时进入下一代。同一份输入每次算出完全相同的代次编号与 `prompt_cache_key`，同一轮内多次重试和缓存命中保持一致。
- **切代次即清旧账**：进入新一代后，上一代的原生历史不再发给上游（它们已记在旧的上游会话下），只保留当前代的原生工具调用、返回和用户消息，加上 `system`/`developer` 指令与未完成的当前工具组，并保证总轮数 < `max_turns`（默认 95）和估算 token < `max_input_tokens`（默认 220K）。
- **同步替换请求头与缓存键**：通过 `header.patch` 更新 `Session-Id` / `Session_id`（确定性 UUID），移除 `Thread-Id` / `Thread_id`，并通过 `json.patch` 设置 `prompt_cache_key`。保留 `Originator`、`User-Agent` 不变。

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 实例开关 |
| `guard_turns` | `true` | 轮数处理开关，兼容旧配置 |
| `max_turns` | `95` | 发给上游的总轮数上限（模型动作 + 用户消息） |
| `window_actions` | `60` | 触发裁剪的窗口轮数阈值（合并计数） |
| `keep_actions` | `24` | 至少保留的近期原生轮数（合并计数） |
| `supplement_user_turns` | `true` | 是否补充用户轮数 |
| `min_user_turns` | `3` | 用户轮数最低值（2–5） |
| `session_turns` | `85` | 每满多少模型动作切换一个上游会话代次（20–95，必须小于 `max_turns`） |
| `session_token_limit` | `200000` | 单个上游会话估算输入超过该值切换代次（40000–240000） |
| `max_input_tokens` | `220000` | 单次请求最大估算输入 tokens（50000–240000） |

要求 `window_actions + keep_actions < max_turns`。默认 90 轮触发，给 100 轮上限留出余量。

只有所有工具结果均已返回的旧工具组会被移除；未完成并行工具组、未知类型、system/developer 指令保持原生。插件只改写当前转发请求，不修改客户端本地历史。

### 补充用户轮数

长会话可能几乎全是模型动作，上游却要求请求里至少有若干条 user 消息。`supplement_user_turns` 默认开启时，插件按模型动作计数：每累计 12 个完整模型动作，如果这一段里没有任何 user 消息，就在安全边界补 1 条自然的开发接续消息（如 `继续刚刚的修改，把剩下的部分改完`，不引入新任务）；补到 `min_user_turns` 为止，不会超过。12 个模型动作固定，不提供配置项。

冻结后活跃窗口可能不足 12 个模型动作（例如 90 轮模型历史只剩 6 个模型轮次），仅靠 12 轮边界会达不到最低值。此时插件只在冻结后的历史中，用最近的完整工具边界补足剩余最低值，绝不打断未完成的工具组；未触发冻结的短历史仍严格按 12 轮边界补。上限约束始终优先，不会为补用户轮数越过 `max_turns`。

触发裁剪后，活跃窗口可能不足 12 个模型动作，此时用最近的完整工具边界补足剩余最低值，绝不打断未完成的工具组；上限约束优先，不会为补用户轮数越过 `max_turns`。

**减少原生轮数不等于减少 token。** 插件不处理 30 万 token 上限，也不触发客户端 `/compact`。长任务的 token 压缩交给客户端自身的自动压缩。插件只改写当前转发请求，不修改 Codex 本地历史；每次仍需接收完整请求，长历史仍有解析和改写开销。

## 密钥脱敏与原生会话指纹（v0.9.2 起）

针对部分中转上游「按会话检测疑似真实密钥，命中后同一会话后续请求全部 400 中止」以及「检测剥离会话标识 / 第三方非官方调用封禁」的风控：

1. **出站密钥脱敏（`redact_secrets` 默认开启）**：在发往上游前把高置信度密钥格式（`sk-` 长 key、`ghp_`/`github_pat_`、`AKIA`/`ASIA`、JWT、私钥块、Bearer token、`password`/`api_key`/`token` 等赋值）替换为短占位符（如 `[REDACTED_API_KEY]`）。示例占位值（`sk-xxx`、`changeme` 等）不替换；JSON 工具参数替换后仍是合法 JSON。也可在 `custom_redact_patterns` 每行填一个正则匹配上游特定敏感词。
2. **脱敏自动换会话（`rotate_on_redact` 默认开启）**：只要本次请求发生了脱敏，就同步轮换一套新的上游会话标识，使即使已被上游标记“中毒”的旧会话也能在下一轮自动恢复，无需手动重开会话。
3. **官方 Codex 原生会话指纹（`native_session_headers` 默认开启）**：
   - 使用 UUIDv7 格式会话 ID（与官方 Codex 一致），`prompt_cache_key` 直接等于会话 UUID（不再使用自定义前缀字符串）；
   - 只发送官方原生的 5 个会话头：`session-id`、`thread-id`、`x-client-request-id`、`x-codex-window-id`、`x-codex-turn-metadata`，并移除旧版本曾写入的非标准变体头（`Session_id`、`X-Session-Id`、`session_id` 等）；
   - 同步更新 body 内 `client_metadata` 的 `session_id`、`thread_id`、`x-codex-window-id` 及 `x-codex-turn-metadata` JSON 内部字段，保持与官方请求体一致。

### 自动脱离上游「会话中毒」黑名单（v0.9.6）

部分上游一旦检测到敏感内容，会按客户端的 `prompt_cache_key` 拉黑整个会话——后续即使发送干净内容也持续返回 400「后续请求已自动中止」，直到换 key。而客户端（如 DSH / Codex）每次请求都会发送同一个 `prompt_cache_key`（非 UUID 字符串），且携带非官方格式的会话头。

v0.9.6 默认开启 `normalize_cache_key`：
- 将所有带 `tools` 的工具会话的 `prompt_cache_key` 通过确定性哈希映射为符合官方 Codex 格式的 UUIDv7，同时把 `session-id`、`thread-id`、`x-client-request-id`、`x-codex-window-id` 与 `client_metadata` 同步为该 UUID，并清理非标准头变体。
- 映射是确定的（同一客户端 key + 同一 `key_namespace` 永远映射到同一个 UUID），不损失缓存复用，却能自动脱离任何已被上游拉黑的旧 key。
- **一键集体解封**：如果以后当前映射后的 key 再次被上游拉黑，只需在插件实例配置里把 `key_namespace`（默认 `ns1`）改成 `ns2` 并保存，所有会话的映射 key 立即全部刷新为新 UUID，无需重开本地会话。

## 安装与升级

1. 从 [Releases](https://github.com/liyw0205/newapi-history-guard/releases) 下载 `plugin.js`，或使用仓库的 `dist/plugin.js`。
2. 在 New API 插件管理上传。它是**请求处理插件**，不是 type-61 供应商渠道插件。
3. 添加插件实例，选择 `liyw0205_history_guard`。不要开启全局作用域，分组和模型列表按需设置，默认留空。
4. 在目标 OpenAI 兼容渠道绑定这个实例。渠道地址填写 Sub2API 地址，密钥填写 Sub2API 令牌。
5. **关闭请求体透传**，避免通过渠道参数覆盖重新写入 `input`。客户端使用 New API 地址和令牌发送 Responses 完整历史。

v0.1.x / v0.2.x / v0.3.x 升级到 v0.5.0 保留插件 key、实例配置和渠道绑定，无需迁移。旧实例激活新版本后立即按新规则运行。

上传新版本不会自动替换当前活动版本，需要在版本列表选择 v0.5.0。New API 的“激活版本”操作会同时启用插件；若暂时保持禁用，只上传文件，稍后再激活。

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
