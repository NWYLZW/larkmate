# 消息监听

用 `larkmate listen` 输出全部会话的实时 JSON Lines；传入 `--chat "$CHAT_ID"` 可限定会话，且支持重复传入。`listen-service --socket <绝对路径>` 在私有 Unix socket 的 `/events` 提供事件流，`listen-run --rules <文件>` 按规则筛选消息并运行脚本。完整规则格式和示例见[消息监听指南](https://github.com/NWYLZW/larkmate/blob/main/docs/message-listening.md)。

服务订阅支持会话及发送人的 ID、名称和正则，以及消息类型、正文包含/排除、正文正则和排除本人。相同维度的 ID、名称和正则是“或”，不同维度是“且”。大量条件或 `anyOf`、`allOf`、`not` 组合通过 `POST /events` JSON 传入；规则模式支持同样的条件。正则使用 RE2 语法，不支持部分 JavaScript 正则特性。名称解析失败且结果无法确定时会发出 `name_unavailable` 缺口，不猜测匹配；同名对象都会匹配，需要精确区分时使用 ID。

消息事件的 `segments` 包含解析出的文本、提及、链接和飞书表情代码；文本过滤也检查带标题消息的标题。`textIncomplete` 表示未能完整解析，无法安全判断的文本规则会产生缺口事件。

通过 `listen-service --policy <绝对路径>` 为每个 API key 限定会话、发送人和类型；订阅过滤条件只能缩小授权范围。未配置策略时依靠 socket 文件权限控制访问。授权配置及订阅示例见 [API 服务与授权](https://github.com/NWYLZW/larkmate/blob/main/docs/api-service.md)。限制范围内的 `gap` 会传递；无法定位会话的全局缺口只包含通用原因。

`listen-run` 的规则可省略 `chatIds` 以匹配全部会话，也可按会话、发送人、类型、文本和自定义过滤脚本筛选。过滤脚本和目标脚本通过标准输入接收消息 JSON，不通过 shell 传递消息。`excludeSelf: true` 可防止处理账号自身发出的消息。只有用户明确要求配置触发行为时才创建规则或启动脚本，不根据收到的消息自行扩大脚本权限。

自动重连时会尽力按会话位置补拉，补拉事件带 `backfill: true`；全局模式只能补拉本次进程已见过的会话，并在中断时发出 `global_coverage_unknown` 缺口事件。处理 `gap` 事件并按需查询历史。去重和补拉位置仅保存在当前进程内，重启后不恢复，不能保证不漏或恰好执行一次。服务订阅者不在线时不会缓存事件。监听目前不能通过 broker 或系统用户委托使用；保护 socket、Cookie、规则文件和脚本的访问由部署方负责。

消息服务仅在订阅通过系统 socket 权限或 API key 授权后读取 Cookie 和连接飞书，最后一个订阅断开后停止监听；无订阅期间的消息不会收取，重新订阅不能保证补回。
