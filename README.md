# New API History Guard

New API 单文件请求处理插件。绑定到选定渠道，处理 `/v1/responses` 完整历史的模型轮数限制与上下文 token 上限，不需要额外部署代理，也不修改 Sub2API。

```text
Codex / Responses 客户端
  -> New API：指定渠道绑定 History Guard
  -> Sub2API：该渠道使用 Sub2API 生成的令牌
  -> Sub2API 内部上游
```

## 安装与渠道选择

1. 从 [Releases](https://github.com/liyw0205/newapi-history-guard/releases) 下载 `plugin.js`，或使用仓库的 `dist/plugin.js`。
2. 在 New API 插件管理上传文件。它是**请求处理插件**，不是 type-61 供应商渠道插件。
3. 在请求插件设置添加实例，选择 `liyw0205_history_guard` 并启用。不要开启全局作用域，分组和模型列表按需要设置，默认留空。
4. 新建或编辑一个 OpenAI 兼容渠道：地址填写 Sub2API 的服务地址，密钥填写 Sub2API 生成的令牌，模型填写实际需要的模型。
5. 在这个渠道的请求插件列表绑定刚创建的实例。**关闭请求体透传**，避免用渠道参数覆盖重新写入 `input`。
6. 客户端改用 New API 地址和 New API 令牌，发起 `/v1/responses` 完整历史请求。

只有绑定了实例的 New API 渠道会处理。一个指向 Sub2API 的 New API 渠道可覆盖该令牌允许访问的所有 Sub2API 上游。插件看不到 Sub2API 最终选中的内部账号；需要不同策略时，创建多个 New API 渠道和插件实例，搭配 Sub2API 令牌的分组权限分流。

首版按 **New API v1.0.0-rc.52**（revision `04dfcbb7128982d78b63a2ecb15f6d20c7305f44`）的原生插件契约开发。旧版本不一定支持这些 hooks 和实例配置。

测试覆盖 Node 回归、对应镜像的原生 fixture，以及空数据库隔离容器中的上传、配置、渠道选择、摘要调用和模拟上游实际转发。测试使用合成历史；第三方上游的计数规则仍需单独验证。

## 默认策略

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| 模型轮数上限 | 100 | 最终保留轮数必须小于该值 |
| 冻结窗口 | 84 | 将完整旧窗口转换为一条引用历史的 user 消息 |
| 近期原生轮数 | 6 | 不压缩最近 6 个模型动作及其工具结果 |
| 上下文上限 | 300000 | 针对 30 万 token 限制 |
| token 安全余量 | 40000 | 默认输入预算 260000；输出上限更大时预留更多 |
| token 估算 | `o200k_base` | 更贴近 OpenAI 兼容模型；`utf8` 字节上界更保守，但可能明显高估 |
| 每张图片预留 | 16384 | 图片保留原生，不转文字或丢弃 |
| 旧历史压缩 | 本地有损摘取 | 每块保留头部与尾部，明确标注省略 |
| 每块摘要 | 12000 字符 | 超预算时继续缩短旧块，最低 128 字符 |

**轮数冻结与 token 压缩是两件事。** 轮数冻结保留旧记录文字，但不减少其 token；只有上下文超预算时才有损压缩旧记录。旧的加密 reasoning 状态不会以加密字段重放，只保留可读部分和说明。

token 预算紧张时，插件会逐步扩大压缩范围，必要时把近期已闭合轮次也纳入摘要，至少保留最新原生轮次；当前消息、未完成工具组、指令和附件仍不会被静默删除。默认使用 `o200k_base` 估算，避免把 UTF-8 字节数误当 token 数。只有这些不可压缩内容本身仍超过预算时才会返回 `history.context_unresolved`。

连续 reasoning、assistant 消息及并行工具调用视为同一个模型动作，工具结果或 user 消息分隔动作。只有已闭合的工具组可以冻结；未完成的并行工具组、未知类型、system/developer 消息、独立图片消息保持原生。旧工具结果中的图片仍以原生 `input_image` 保留，按原顺序附在历史块后面。

固定窗口使追加完整历史时已冻结的旧前缀尽量稳定，但 token 压缩、指令边界或渠道参数变更仍会影响缓存。插件无会话存储，不修改客户端本地历史，也不自动触发 Codex 的 `/compact`。

客户端手动压缩会真正缩短随后发送的历史；本插件只改写当前转发请求，下一次仍要接收并检查客户端的完整历史，因此即使有缓存也存在额外开销。长任务中偶尔手动压缩已能满足需要时，可以保持插件禁用。

## 可选模型摘要

默认**不联网、不外发历史**。选择模型摘要后，填写摘要 API Base URL、密钥和模型。URL 可填写 `https://host`、`https://host/v1` 或完整的 `https://host/v1/chat/completions`；插件会补齐路径。仅将旧历史文字发送到该服务，不发送图片和渠道密钥；调用可能额外计费。

每请求默认最多 2 次摘要调用，可设 1–4 次，每次文字源最多 60000 字符。先验证本地摘取能满足预算，再尝试模型摘要；不可压缩内容已经超预算时不调用摘要。接口失败立即保留本地结果，同一运行时对该摘要服务暂缓重试 60 秒；一次摘要耗时达到 1 秒后不再开始下一次调用。摘要仍过大时保留本地结果。宿主单次网络调用可能等待 15 秒，插件无法取消正在进行的同步调用，因此模型摘要仍可能增加首请求延迟。

同一运行时会复用相同文字源、摘要配置和密钥的摘要结果，并缓存逐条历史和重复文本片段的 token 计数。缓存有大小和数量上限，仅保存在运行时内存；运行时重建、池中不同运行时或缓存淘汰都可能导致重新计算或调用。它不是会话持久化，不能保证跨请求总是命中。需要避免摘要服务等待时，选择默认的本地有损摘取模式。

摘要接口必须是独立可达的 Chat Completions 服务，不要指回相同插件处理链或经过 Responses 转换的同一渠道，避免循环。摘要密钥只存 New API 实例配置，勿写入插件源码或仓库。

默认 `o200k_base` 使用 `js-tiktoken` 估算纯文本，避免把 UTF-8 字节直接当 token 数导致长英文、代码和 JSON 被高估数倍。第三方渠道可能使用不同 tokenizer；`utf8` 仍可作为保守模式，但会更早压缩或拒绝。保持足够余量，不要把预算顶到 300000。

## 边界与错误

- 只处理 `/v1/responses` 的数组 `input` 完整历史。Chat Completions、Claude、Gemini、Realtime 和 `/responses/compact` 不处理；不要依赖 Chat -> Responses 转换后才压缩。
- 有 `previous_response_id`、`conversation`、`generate:false` 或非数组 `input` 时跳过。增量/服务端保存的历史不在当前请求内，插件不能安全重建；客户端必须发送完整历史。
- 请求体透传跳过修改 hooks；`egress` 只能检查和拒绝。关闭透传后才能压缩。
- 如果压缩旧历史后仍超出估算预算，`history.context_unresolved` 会返回估算值、预算值和估算方式；插件不偷偷删除近期原生历史、指令、未闭合工具组或附件。客户端仍需 `/compact` 或换更大上下文渠道。
- 图片额度是配置的估算值，不是真实视觉 token 计数。PDF、文件、音视频、远端附件的展开文本不可见，不能保证它们的真实上下文大小；不应把本插件当附件 token 计量器。
- 摘取和模型摘要都会丢失旧细节；不保证长任务永不需要客户端压缩。未知的渠道轮数定义、服务端隐式历史、上游总配额或加密内容解密错误不在本插件解决范围。
- 超过 510 个需复制的媒体字符串时拒绝修改，避免超过宿主 512 条 JSON Patch 操作限制。
- 不在插件中打印历史或密钥。New API 自己的插件步骤日志可能包含变更记录，应按私密请求日志管理。

## 构建与测试

```sh
npm ci --ignore-scripts
npm run check
npm run fixtures
npm run fixtures:performance
```

Node.js 22+。构建结果为自包含同步 ESM，上传文件不需要 node_modules，大小低于 New API 的 8 MiB 限制。`dist/SHA256SUMS` 可校验成品。

使用对应 New API 镜像的原生 CLI：

```sh
docker run --rm --network none -v "$PWD/dist:/fixture:ro" \
  --entrypoint /new-api calciumion/new-api@sha256:3015ce453f9a0cc1b4f332e145b5006a813f0b9a03e7c7573fde9a6ae528f015 \
  plugin lint /fixture/plugin.js
docker run --rm --network none -v "$PWD/dist:/fixture:ro" \
  --entrypoint /new-api calciumion/new-api@sha256:3015ce453f9a0cc1b4f332e145b5006a813f0b9a03e7c7573fde9a6ae528f015 \
  plugin test /fixture/plugin.js --fixture /fixture/fixtures.json
```

测试仅使用合成数据，不调用真实付费上游。生产安装后需用专用测试令牌验证一次真实 Sub2API 请求；纯函数、原生运行时和模拟上游测试都不能证明第三方渠道的实际计数规则。

`dist/performance-fixtures.json` 用约 455 万字符的合成代码历史测试分词耗时，可同样传给原生 `plugin test --fixture`。v0.1.4 在对应宿主的 5 秒 JavaScript 时限处失败；v0.1.5 在同一输入上通过 outbound 和 egress。该样例不代表所有历史长度、附件或并发场景的时延。

`scripts/host-integration.mjs` 进一步测试上传、实例保存、渠道绑定、dry_run 媒体补丁、摘要网络调用和真实 relay 到模拟上游。**只在自己的空数据库测试容器使用**，脚本会创建临时管理员、渠道和令牌，拒绝已初始化的实例。默认容器端口为 localhost:18973，模拟上游绑定 Docker 网桥地址 172.17.0.1:18974；容器添加 `host.docker.internal:host-gateway`，使用独立 `/data` tmpfs，绝不挂载生产数据。

## 许可

MIT。第三方 tokenizer 许可见 `dist/THIRD_PARTY_LICENSES.txt`。
