# 消息图片附件与识图模型路由

Agent 可以在普通对话里看到用户发送的图片，也可以按需识别项目 `assets/` 中已有的图片。图片是**本条消息的附件**，不是长期挂接的上下文——这与文档附件（`attachedDocIds`）语义不同。

相关实现：`src/services/project-image.ts`（存储与安全校验）、`src/main/ipc/chat.ts`（闸口与视觉路由）、`src/agents/builtin-tools/vision-tools.ts`（识图工具）、`src/renderer/chat-images.js`（输入区 UI）。

## 1. 支持范围与边界

| 维度       | 约束                                                                      |
| ---------- | ------------------------------------------------------------------------- |
| 格式       | PNG / JPEG / WebP，且**文件头必须与扩展名一致**（magic bytes 校验）       |
| 单张大小   | ≤ 10 MiB                                                                  |
| 单条消息   | ≤ 4 张（去重后计数）                                                      |
| 存储位置   | `projects/<projectId>/assets/`（随 `projects/` 整体参与备份与项目导出）   |
| 文件名     | `chat_<sha256-16>.<ext>`，服务端生成，不接受用户提供的文件名              |
| 数据库     | `message_attachments` 表只存相对路径与元数据，**base64 绝不入库**         |
| 生效路径   | 仅普通 Agent 对话；以 `/` 开头的命令消息与引导式 GDD 问答拒收图片（本次消息不发出）。圆桌面板「一键召开」发出的是普通消息，不受此闸约束 |

删除文档不会删除 `assets/` 图片——图片可能被其他文档或消息复用。

## 2. 上传与发送链路

1. 渲染层把文件读成 data URL → `chat:upload-image` → `saveProjectImageDataUrl()` 落盘并返回 `{ path, mediaType, sizeBytes }`；缩略图 chip 立刻可预览。
2. 发送时 `chat:stream` 携带 `imagePaths`（项目内相对路径数组），`createImageRefs()` 逐张复核：路径规范化 → 越界/符号链接/存在性/大小/内容类型 → 得到可信 `ProjectImageRef`。
3. 复核通过且能解析出可用识图模型，才写入用户消息并登记 `message_attachments`；任一环节失败都**不写消息**，图片留在输入区可直接重试（错误经 `chat:stream-error` 带 `code` 返回）。

校验失败一律是中文可执行文案（例如「图片内容与扩展名不匹配」「单条消息最多添加 4 张图片」），符合错误文案公式。

## 3. fail-closed 识图路由

视觉能力在模型相关设置中声明：`llm.model_capabilities` 按 `供应商:模型名` 保存 `{ supports_images: boolean }`，例如 `openai:gpt-4o`。当前模型明确声明支持图片输入时，直接使用当前模型；否则使用可选的备用识图模型 `vision.provider` + `vision.model`（凭据复用该服务商在 `llm.providers` vault 中的 Key/BaseURL，见 [API.md §7](API.md)）。旧配置保留这两个键，原识图模型自动成为备用识图模型，无需重新填写。

含图消息与 `view_image` 共享上述解析顺序。未声明能力的模型按不支持图片处理，不根据模型名称自动启用。「支持图片输入」是用户对模型能力的声明，不能让文本模型获得识图能力；用于整轮 Agent 运行的模型还需支持工具调用。**核心不变式：宁可失败，不可静默降级到文本模型**。

| 场景                             | 行为                                                              |
| -------------------------------- | ----------------------------------------------------------------- |
| 当前模型未声明支持图片，且未配置完整备用识图模型 | 拒发消息，`code = VISION_NOT_CONFIGURED`，提示在模型设置启用图片输入或配置备用识图模型 |
| 服务商凭据不全 / 模型名为空      | `createLLMProviderFor(..., { required: true })` 返回错误并中止本轮 |
| 专家子 Agent 的模型绑定          | 仍沿用旧行为（`required: false`，凭据缺失回退主模型并上板提示）    |
| 图片走斜杠命令 / 引导模式        | `code = IMAGES_UNSUPPORTED_PATH`，消息不发出                       |

含图片的这一轮**整轮 ReAct** 都使用解析出的识图模型（`runAgentStream` 的 `providerId`/`model`/`requireProviderBinding: true`），因为工具续轮的回复同样要能理解图片。当前模型已声明支持图片但凭据无效时明确报错，不静默改用备用模型。

## 4. 像素只发一次

`LLMMessage` 新增两个本地字段，`wireMessages()` 在出网前剥离本地元数据、只按显式信号生成多模态 part：

- `attachments`：附件引用（路径 + 元数据），用于历史回放渲染与容量估算，**永不出网**（连相对路径都不进报文，避免泄露本地结构）。
- `activeImageDataUrls`：仅本次视觉运行由 `prepareVisionContext()` 填充，`wireMessages` 据此生成 `image_url` part；缺省时消息保持纯文本。

因此一条历史带图消息在后续轮次不会被重发像素：`prepareVisionContext` 只给**最新**用户消息编码 data URL，更早的带图消息降级为文本尾注 `[本消息附带图片：assets/xxx.png；如需查看请调用 view_image]`。Agent 需要回看时用 `view_image` 按路径重新读取——这是明确的、可解释的按需成本，而不是每轮自动重放。

容量估算与之一致：`countMessageImages()` 取 `activeImageDataUrls` 优先、否则取 `attachments`，按 `IMAGE_TOKEN_ESTIMATE`（1000/张）计费，`countRequestTokens`（服务层逐请求预算）与 `estimateMessagesTokens`（历史截断预算）共用同一口径。

## 5. 工具

| 工具                  | 分组                    | 说明                                                                        |
| --------------------- | ----------------------- | --------------------------------------------------------------------------- |
| `list_project_images` | READ_ONLY（Ask/Edit）   | 列出项目 `assets/` 图片（路径/类型/大小/修改时间，最多 200 个，新→旧）      |
| `view_image`          | READ_ONLY，`sequential` | 用视觉模型识别一张项目图片，可选 `question` 指定关注点；未配置时返回中文指引 |
| `delete_document`     | WRITE，`sequential`     | 删除文档（见 §6）                                                           |

两者都**不进** `SUB_AGENT_TOOLS`：专家子 Agent 不并发改着触发视觉 API，识图统一由主 Agent 汇聚后再派发协作任务。

当前消息已附带的图片模型能直接看到，`view_image` 的描述里显式要求"不要对当前图片重复调用"，避免多付一次视觉请求。

## 6. delete_document（危险写工具）

删除是唯一不可逆的文档操作，因此做成带确认的专用工具，而不是让 Agent 自行调服务层：

- 仅 Edit 模式；专家子 Agent 不在白名单（权限闸 + schema 双重拒绝）。
- 前置校验：有当前项目、文档存在、文档属于当前项目（跨项目删除直接拒绝）。
- 删除前工具自己弹确认卡片（复用 `ask_user` 交互通道与 `requestAskUserReply`），选项只有「确认删除」；取消 / 跳过 / 停止一律不删。
- 成功后返回 `documentDeleted: true` 并回调 `context.onDocumentDeleted(docId)`；`chat.ts` 据此从 `attachedDocIds` 移除并向渲染层广播 `document:deleted`，文档树/预览/附件条随之刷新。

## 7. 渲染层

- 输入区：图片按钮选文件、输入框直接粘贴剪贴板图片、以及「从项目图片选择」浮层（`project:list-images`）。`state.pendingImages` 是**项目级**草稿——切换或删除项目时必须清空（跨项目路径无法解析），同项目内切换对话则与输入框文字一样保留草稿。
- 发送成功才按路径移除草稿；校验失败、闸口拒发、生成报错都保留，用户可原样重试。
- 历史回放：`chat:history` 的消息带 `attachments`，气泡内渲染缩略图（相对路径经 `resolveAssetSrc` 升级为 `file://`，沿用生图功能的路径白名单，不接受任意路径）。
- 设置页模型相关参数：为当前供应商与模型保存「支持图片输入」开关；切换供应商或模型时回填对应能力，不将开关套用到其他模型。模型快速切换列表为声明支持图片的模型显示图片标识。
- 设置页「备用识图模型」区块：选择服务商 → 「拉取模型」打开自定义模态列出候选（名称含 `v/vl/4o/omni/vision` 的排在前面并标注，仅作提示不强制）→ 点选或手动输入 → 保存配置生效。禁止使用原生 `prompt()`。

## 8. 回归测试

| 文件                              | 覆盖                                                          |
| --------------------------------- | ------------------------------------------------------------- |
| `tests/project-image.test.ts`     | 服务层：magic bytes、大小/数量上限、路径穿越、符号链接、落盘   |
| `tests/message-attachments.test.ts` | 附件持久化：逐行写入（无 base64）、按消息分组读取与字段映射   |
| `tests/vision-tools.test.ts`      | 两个工具的权限分组、未配置提示、fail-closed 绑定、取消         |
| `tests/chat-image-gate.test.ts`   | chat.ts 闸口：四类拒发码、视觉路由参数、像素不重发、DB 回放、`document:deleted` 广播与挂接清理 |
| `tests/delete-document-tool.test.ts` | 删除确认卡片全路径（确认/取消/跳过/停止）与权限隔离          |
| `tests/context-budget.test.ts`    | `wireMessages` 多模态转换与图片预算去重计费                    |
