# 监听飞书消息

LarkMate 使用当前用户的飞书 Cookie 监听消息，默认覆盖全部会话，也可通过 `--chat` 限定监听范围，并用 `search` 或 `chats` 查询会话 ID。监听不会主动标记消息为已读。监听进程需要持续运行；退出后不会在后台继续收取消息。

## 本地事件服务

```sh
mkdir -p "$HOME/.larkmate/events"
chmod 700 "$HOME/.larkmate/events"
larkmate listen-service --socket "$HOME/.larkmate/events/messages.sock"
```

默认监听全部会话；传入 `--chat "$CHAT_ID"` 可限制范围，并可重复指定。也可用 `--all` 显式表示全局监听。其他本机程序通过 Unix socket 订阅 JSON Lines：

```sh
curl -N --unix-socket "$HOME/.larkmate/events/messages.sock" http://localhost/events
```

订阅时可以通过查询参数为每个连接独立设置过滤条件：

| 参数 | 作用 |
| --- | --- |
| `chat` | 会话 ID，可重复传入 |
| `sender` | 发送人 ID，可重复传入 |
| `type` | 消息类型数字，可重复传入；`4` 表示文本 |
| `contains` | 正文包含指定文本 |
| `excludeContains` | 正文不包含指定文本 |
| `excludeSelf` | 设为 `true` 时排除当前账号发出的消息 |

同一参数多次出现时，满足其一即可；不同参数之间须同时满足。文本匹配区分大小写。示例：

```sh
curl -N -G --unix-socket "$HOME/.larkmate/events/messages.sock" \
  --data-urlencode "chat=$CHAT_ID" --data-urlencode 'type=4' \
  --data-urlencode 'contains=需要处理' --data-urlencode 'excludeSelf=true' \
  http://localhost/events
```

条件格式错误或包含未知参数时，服务返回 HTTP 400。与订阅相关或范围未知的 `gap` 事件仍会发送；启动服务时通过 `--chat` 指定的范围始终生效，订阅过滤无法扩大该范围。自定义过滤脚本用于下述规则模式，订阅连接不执行脚本。

socket 为 `0600`，父目录必须归当前用户所有且不能被其他用户写入。订阅过滤仅用于筛选事件，并非权限控制：能访问 socket 的连接者可以自行设置过滤条件，或订阅服务配置范围内的全部消息。订阅者不在线时不保存事件。也可用 `larkmate listen` 直接向标准输出流式输出，不启动服务；该命令同样支持 `--chat` 限定会话。

## 规则与脚本

创建私有 JSON 文件，例如：

```json
{
  "version": 1,
  "rules": [
    {
      "name": "process-request",
      "chatIds": ["123456789"],
      "senderIds": ["987654321"],
      "types": [4],
      "contains": "需要处理",
      "excludeContains": "无需处理",
      "excludeSelf": true,
      "filter": { "path": "/absolute/path/filter", "args": [], "timeoutSeconds": 10 },
      "run": { "path": "/absolute/path/handler", "args": [], "timeoutSeconds": 30 }
    }
  ]
}
```

执行 `chmod 600 rules.json`，将示例 ID 和脚本路径改为实际值，然后运行：

```sh
larkmate listen-run --rules ./rules.json
```

`run` 必填；省略 `chatIds` 或传入空数组时匹配全部会话，填写会话 ID 时只匹配指定会话。其他筛选项可省略，填写的条件同时生效。`types` 使用消息类型数字，`4` 表示文本；`contains` 和 `excludeContains` 区分大小写。`excludeSelf` 为 `true` 时跳过当前账号发送的消息。

过滤器和目标脚本均为固定的绝对可执行文件路径，`args` 为固定参数；消息不会经由 shell 解析。每次调用时，通过标准输入传入一行消息 JSON。过滤器退出码 `0` 表示匹配，`1` 表示不匹配，其余退出码或超时均视为错误；仅在匹配成功时执行 `run`。过滤器和脚本的标准输出与标准错误不会被转发，失败信息写入监听进程的标准错误。脚本默认超时时间为 30 秒，可配置为 1–600 秒。规则按顺序执行，脚本执行失败不会自动重试。

规则文件必须由当前用户或 root 拥有，不能对组或其他用户开放写权限。脚本以启动监听进程的系统用户身份运行；部署方应保护规则文件、脚本及其目录。监听服务和规则模式目前使用持有 Cookie 的账号直接运行，不能通过受限 broker 或系统用户委托调用。

## 事件与恢复

`message` 事件包含 `id`、`chatId`、`senderId`、`position`、`type`、`text`、`createTime` 等字段。文本无法完整解析时 `textIncomplete` 为 `true`；其他消息类型的 `text` 可能为 `null`。规则模式仅对 `message` 执行脚本，`gap` 事件写到标准错误。

连接中断后会自动重连，并在进程保持运行期间按会话位置尽力补拉消息；补拉的消息带有 `backfill: true` 标记。全局模式仅能补拉当前进程已收到过消息的会话；中断期间新出现或此前未收到消息的会话可能遗漏，因此会发出 `global_coverage_unknown` 缺口事件。若出现补拉失败、位置不可读或超出补拉上限等情况，也会输出 `gap`，调用方应检查并按需通过 `history` 补查。去重状态与会话位置均保存在内存中，进程重启后不会恢复；不保证事件不丢失，也不保证脚本恰好执行一次。
