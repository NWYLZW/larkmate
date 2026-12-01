# 发送与群组

只在用户要求的目标和内容明确时发送消息或文件；从 `search`、`chats` 等结果取得网页客户端数字 ID，确认目标后再操作。`chat-open --id` 会打开或创建私聊。

```sh
larkmate send --chat "$CHAT_ID" --text '消息内容'
larkmate send --chat "$CHAT_ID" --text '回复内容' --reply-to "$MESSAGE_ID"
larkmate send --chat "$CHAT_ID" --text '话题中的回复' --reply-to "$MESSAGE_ID" --thread
larkmate send --chat "$CHAT_ID" --text '@名称 消息内容' --mention "$MEMBER_ID:名称"
larkmate send --chat "$CHAT_ID" --text '@所有人 消息内容' --mention 'all:所有人'
larkmate emoji-list --query '大笑'
larkmate send --chat "$CHAT_ID" --text '你好 :LAUGH:' --emoji LAUGH
larkmate send-rich --chat "$CHAT_ID" --json ./message.json
larkmate send-file --chat "$CHAT_ID" --file ./report.pdf
larkmate send-image --chat "$CHAT_ID" --file ./image.png
larkmate message-edit --message "$MESSAGE_ID" --text '修改后的文本'
larkmate message-recall --message "$MESSAGE_ID"
larkmate message-forward --chat "$CHAT_ID" --message "$MESSAGE_ID" --to "$TARGET_CHAT_ID"
larkmate reaction-add --message "$MESSAGE_ID" --emoji DarkThumbsup
larkmate reaction-remove --message "$MESSAGE_ID" --emoji DarkThumbsup
larkmate favorite-add --chat "$CHAT_ID" --message "$MESSAGE_ID"
larkmate favorite-remove --favorite "$FAVORITE_ID"
```

同一用户只需提供一次 `--mention`，正文中所有匹配的提及都会生效。

使用 `emoji-list` 按名称或代码查询可用的飞书原生表情；`send` 的 `--emoji` 可重复指定，每个 `:代码:` 会转成正文表情。普通 Unicode 表情直接写入文本即可。受限代理和 API key 调用 `emoji-list` 时需要允许该命令和全局访问。

个人收藏的单个表情是独立的消息类型，可查询、发送、添加、移除或下载：

```sh
larkmate stickers-list
larkmate sticker-send --chat "$CHAT_ID" --id "$STICKER_ID"
larkmate sticker-add --key "$STICKER_KEY"
larkmate sticker-add-file --file ./sticker.gif
larkmate sticker-remove --id "$STICKER_ID"
larkmate sticker-move --id "$STICKER_ID" --position 1
larkmate sticker-download --id "$STICKER_ID" --output ./sticker.gif
larkmate stickers-export --output ./my-stickers
```

列表中的 `previewUrl` 可用于识别表情；`history` 的表情消息提供资源键。`sticker-move` 的位置从 1 开始，1 表示置顶；移动前检查收藏是否变化，提交后读回结果。若结果未确认，先查询收藏顺序再决定是否重试。批量导出要求输出目录不存在，保存原文件并生成带格式和结果的 `manifest.json`；`partial` 表示部分下载失败。受限代理或系统用户委托需要分别授权使用的命令，收藏的查询和管理需要 `allowGlobal`，发送还需要目标会话权限；下载和添加本地文件由调用方读写文件，并受 `maxFileBytes` 限制。批量导出需要同时授权 `stickers-list` 和 `sticker-download`。

`send-rich` 的 JSON 使用 `segments` 数组，支持文本、链接、用户提及和表情；可选 `title` 用于发送带标题的消息：

```json
{"title":"标题","segments":[{"type":"text","text":"请查看 "},{"type":"link","text":"参考链接","url":"https://example.com/"},{"type":"text","text":" "},{"type":"mention","text":"@名称","userId":"123"}]}
```

表情片段写作 `{"type":"emoji","key":"LAUGH"}`，代码可从 `emoji-list` 获取。

`userId` 使用飞书网页数字 ID；`all` 表示 @所有人，受群权限限制。代理、系统用户委托或 API key 需允许 `send-rich`；在现有策略中，带提及或引用的发送还需要全部会话授权。

文件须为非空普通文件且不超过 100 MiB。`accepted` 表示服务器返回相应 ID，`submitted_unconfirmed` 表示未可靠确认接收；不确定时先检查实际状态再决定是否重试。

使用受限代理或系统用户委托发送文件或图片时，需要相应命令和目标会话的授权；文件由 Agent 自身读取，且还受策略 `maxFileBytes` 限制。

图片支持 PNG、JPEG、GIF 和 WebP 格式，大小不超过 10 MiB。`message-edit` 会以纯文本替换原消息内容，无法保留原有的富文本格式或提及。`--emoji` 需传入飞书表情名称，默认值为 `DarkThumbsup`。`favorite-add` 成功确认时会返回收藏 ID，供 `favorite-remove` 使用；该收藏 ID 也可从 `favorites` 首页获取。发送、编辑、撤回、转发、表情及收藏操作均须遵循用户的明确意图。

回复已有回复时，需同时传入 `--reply-root`，其值取目标消息的 `rootId`；若目标消息是回复链的第一条，则只需传入 `--reply-to`。`history` 会返回每条消息的 `rootId` 和 `parentId`。

群内普通引用回复与消息话题不同。用户要求在某条群消息下创建话题并回复时，使用 `--reply-to` 指向原消息并加 `--thread`；继续回复话题内某条回复时，使用该回复的 ID 和原消息 ID 分别传给 `--reply-to`、`--reply-root`，并加 `--thread`。`send-rich` 同样支持这些参数。不要只凭 `rootId`、`parentId` 或提交成功就断言话题创建成功；必要时核对飞书话题界面，未确认时避免重复发送。

```sh
larkmate group-members --chat "$CHAT_ID"
larkmate group-settings --chat "$CHAT_ID"
larkmate group-settings-schema
larkmate group-admins --chat "$CHAT_ID"
larkmate group-join-history --chat "$CHAT_ID"
larkmate group-requests --chat "$CHAT_ID"
larkmate group-create --name '群名称' --member "$MEMBER_ID"
larkmate group-invite --chat "$CHAT_ID" --member "$MEMBER_ID"
larkmate group-update --chat "$CHAT_ID" --name '新名称'
larkmate group-update --chat "$CHAT_ID" --description '新描述'
larkmate group-avatar-set --chat "$CHAT_ID" --file ./avatar.png
larkmate group-nickname-set --chat "$CHAT_ID" --nickname '群昵称'
larkmate group-bot-info --chat "$CHAT_ID" --bot "$BOT_ID"
larkmate group-bot-protection --chat "$CHAT_ID" --bot "$BOT_ID" --allow-member-removal
larkmate group-dissolve --chat "$CHAT_ID"
```

`--member` 可重复指定。创建或邀请机器人默认限制普通成员移除，`--allow-member-removal` 可关闭该限制。机器人邀请结果中的 `verified` 表示移除限制已读回。遇到 `GROUP_CREATED_PARTIAL` 或 `INVITE_PARTIAL` 时，先检查已产生的群或成员变化，不要盲目重复操作。

群头像支持 PNG、JPEG 和 WebP 格式，文件大小上限为 10 MiB。通过委托或代理调用时，图片由调用方读取，并受目标会话及文件大小授权限制。群昵称传入空字符串可清除。

`group-settings` 可读取群主、公告、发言和群权限设置；`group-settings-schema` 列出可修改的字段与值。使用 `group-settings-set --chat "$CHAT_ID" --json <文件>` 修改所需字段，`--json -` 从标准输入读取。它会按字段更新，并可配置入群审批、邀请、@全体、历史消息可见性及受限模式等；修改前先读取当前设置。群公告暂不支持修改。

`group-admin-add` 和 `group-admin-remove` 分别设置或撤销管理员；`group-owner` 转让群主，`group-remove` 移除成员，`group-leave` 退出群聊，均需要明确的目标和用户意图。`group-post-set` 配置发言模式，`group-post-users` 查询白名单。`group-requests` 查询入群申请；用 `group-request-approve` 或 `group-request-reject` 处理指定用户的申请。`group-link` 创建可用于入群的邀请链接，应保护链接；默认有效期 7 天。

群操作的可用性受当前用户的群角色和飞书权限限制。对于 `submitted_unconfirmed`、`EFFECT_UNKNOWN` 或部分成功，先查询群设置、成员或申请状态，不盲目重试。
