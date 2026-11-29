# API 服务与 API key 授权

LarkMate 提供通用的 HTTP API 服务与 Unix socket 消息服务，两者可共用同一份策略文件。每个 API key 均可独立配置对应的飞书账号、允许调用的操作及可接收的消息范围。服务使用配置的飞书 Cookie 访问飞书，因此仍受对应账号权限的限制。

## 创建 key 和策略

先在服务运行用户的私有目录创建 key：

```sh
mkdir -p "$HOME/.larkmate/keys"
chmod 700 "$HOME/.larkmate/keys"
larkmate api-key-create --output "$HOME/.larkmate/keys/agent-a.key"
```

命令只输出 key 文件路径和 SHA-256 摘要；将摘要填入策略，key 文件交给需要访问服务的调用方。不要把 key、Cookie 或包含 key 的请求头放进代码仓库或日志。为每个调用方创建不同的 key，便于单独调整权限或撤销。

例如，将以下内容保存为 `~/.larkmate/api-policy.json`，替换摘要和数字 ID：

```json
{
  "version": 1,
  "keys": [
    {
      "name": "agent-a",
      "sha256": "替换为 api-key-create 输出的 64 位摘要",
      "credentialsFile": "/绝对路径/account-a.json",
      "api": {
        "version": 1,
        "allow": ["chat-info", "history"],
        "chatIds": ["123"]
      },
      "events": [
        { "chatIds": ["123"], "senderIds": ["456"], "types": [4] }
      ]
    }
  ]
}
```

策略文件须使用绝对路径，归服务用户或 root 所有，且不能允许组用户或其他用户写入；建议设置为 `chmod 600 ~/.larkmate/api-policy.json`。策略不能是符号链接。`api` 和 `events` 可分别省略：省略后该 key 就不能使用对应的服务。增加 `keys` 条目可为不同调用方设置不同权限。

服务模式仅使用受保护的凭据文件；若环境中存在 `LARKMATE_COOKIE`，启动会拒绝并提示移除该变量。API 调用先校验 key、命令及资源范围，再读取对应 Cookie；服务不提供读取 Cookie 的接口。消息服务在订阅通过授权后才读取 Cookie 和连接飞书，最后一个订阅断开后停止监听。Cookie 仅供服务处理使用，内存回收由运行时管理，无法保证即时擦除。

这里的授权是服务程序的访问控制，不是对服务器管理员或进程内存的加密隔离。为隔离不同账号，应使用独立系统用户或容器、受保护的文件和服务进程；能够读取进程内存、凭据文件或控制服务进程的用户仍可能获取 Cookie。

`credentialsFile` 将 key 绑定到服务端的飞书账号，使用与现有 `credentials.json` 相同的 `{"cookie":"..."}` 格式。凭据文件须是服务用户或 root 拥有、仅所有者可访问的普通文件，不能是符号链接；保护好上级目录和 ACL。多个 API key 既可绑定至同一账号，也可分别绑定至不同账号。调用方仅持有 API key，无法在请求中指定其他凭据文件。若未配置账号绑定，API 服务沿用启动时指定的账号。账号绑定的文件会在每次 API 操作时读取，更新后用于后续调用；进行中的调用可能仍使用原凭据。

`api.allow` 指定允许调用的命令；`chatIds` 限定会话。运行 `larkmate api-commands` 查看可用命令、调用方法和权限范围。某些全局操作、妙记以及附件操作还需要对应的策略字段，完整含义见 [Agent 权限委托指南](agent-broker.md)中的策略说明。请按需授权，避免使用全局授权来代替具体范围。

`events` 是授权规则数组，任一规则匹配即可接收；单条规则中的 `chatIds`、`senderIds` 和 `types` 同时生效，每个数组可包含多个值。`senderIds` 和 `types` 可以省略；每条规则必须指定 `chatIds`，或明确设置 `"allChats": true` 允许所有会话。授权使用稳定的数字 ID；调用方还可以在订阅时用名称、正则和组合条件进一步过滤，但不能扩大 key 的授权范围。

修改策略后，新 API 请求和后续消息事件会读取新策略。已开始执行的 API 请求可能完成；消息服务还会定期检查有效订阅并断开已撤销的连接。建议通过创建新的受保护文件并原子替换策略文件来更新，避免读取到不完整的内容。

## 启动通用 API 服务

```sh
larkmate api-service --policy "$HOME/.larkmate/api-policy.json" --port 18765
```

默认只监听 `127.0.0.1`，每个请求都必须在 `X-API-Key` 或 `Authorization: Bearer` 请求头中提供 key。`GET /v1/commands` 返回当前 key 可使用的命令；`POST /v1/call` 执行操作。例子从文件读取 key，不把 key 写在命令参数里：

```sh
export LARKMATE_API_KEY_FILE="$HOME/.larkmate/keys/agent-a.key"
node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
const key = (await readFile(process.env.LARKMATE_API_KEY_FILE, 'utf8')).trim();
const response = await fetch('http://127.0.0.1:18765/v1/call', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': key },
  body: JSON.stringify({ command: 'chat-info', service: 'client', method: 'chatInfo', args: ['123'] }),
});
console.log(await response.text());
JS
```

`POST /v1/file` 传输文件和图片。请求使用 `Content-Type: application/octet-stream`，`X-Larkmate-File` 为 UTF-8 JSON 元数据的 base64url 编码：

- 上传时元数据为 `{"command":"send-file","chatId":"123","name":"a.txt","size":5}`，请求体为文件字节；发送图片使用 `send-image`，设置群头像使用 `group-avatar-set`。
- 下载时元数据为 `{"command":"download-file","chatId":"123","messageId":"456","key":"attachment-key","position":1}`，请求体为空，成功响应体为文件字节。消息 ID、附件 key 和 position 来自对应会话的历史消息；服务会核对它们确实属于该消息。

文件内容通过请求或响应传输，服务端不会按调用方提供的本地路径读取文件。文件操作必须分别在 `api.allow` 中授权，并受会话及大小限制。

如需绑定非回环地址，必须配置 TLS：

```sh
larkmate api-service --policy "$HOME/.larkmate/api-policy.json" \
  --host 0.0.0.0 --port 18765 --tls-cert /absolute/path/cert.pem --tls-key /absolute/path/key.pem
```

证书与私钥路径必须为绝对路径，私钥须归服务用户或 root 所有且仅允许所有者访问。调用方应验证服务端证书并通过 HTTPS 传输 key。

## 为消息服务授权

```sh
larkmate listen-service --socket "$HOME/.larkmate/events.sock" \
  --policy "$HOME/.larkmate/api-policy.json"
```

每个消息服务进程监听一个账号。监听指定账号时，在命令名前使用 `--credentials-file /绝对路径/account-a.json`，并为不同账号启动不同的 socket。绑定了账号的 key 只能连接匹配该凭据文件的消息服务；未绑定账号的 key 只能连接使用默认凭据的消息服务。活跃订阅使用启动监听时读取的 Cookie；所有订阅断开后，下次订阅会重新读取凭据。如果现有监听服务使用了 `--credentials-file` 指定非默认文件，请为其 key 添加相同的 `credentialsFile`，以继续订阅。

通过 Unix socket 连接 `/events`，同样在请求头提供 key。以下示例读取服务授权范围内的事件：

```sh
export LARKMATE_API_KEY_FILE="$HOME/.larkmate/keys/agent-a.key"
node --input-type=module <<'JS'
import http from 'node:http';
import { readFile } from 'node:fs/promises';
const key = (await readFile(process.env.LARKMATE_API_KEY_FILE, 'utf8')).trim();
const request = http.get({
  socketPath: `${process.env.HOME}/.larkmate/events.sock`,
  path: '/events',
  headers: { 'x-api-key': key },
}, response => response.pipe(process.stdout));
request.on('error', console.error);
JS
```

订阅时还可传过滤条件，详见[消息监听指南](message-listening.md)。默认 socket 权限为 `0600`；需要由其他系统用户连接时，可在已配置 key 策略的前提下设置 `--socket-mode 0660`，由部署方安排目录、socket 所属组及 key 文件的访问权限。未指定 `--policy` 时，消息服务只依靠 socket 文件权限控制访问。
