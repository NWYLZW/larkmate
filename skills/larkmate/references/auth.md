# 登录态与恢复

先运行 `larkmate status`。受限代理和系统用户委托应先检查各自的授权，不读取浏览器 Cookie、不切换账号，也不把 `POLICY_DENIED` 当成登录过期。仅在当前用户的直连模式下，根据用户的登录或修复请求处理凭据；`authenticate` 返回 401 或 `AUTH_FAILED` 时可尝试恢复。单个资源无权限、网络故障或写入结果不确定不等同于登录过期。

用户要求扫码登录时，优先运行 `larkmate login-qr`，让进程保持运行并读取逐行 JSON 事件：`qr` 事件的 `path` 是本机 PNG 文件，用图片方式展示给用户；提示用户通过飞书扫一扫并在手机上确认。接着等待 `waiting`、`scanned`、`ready` 等事件，直到进程结束；不要在收到 `qr` 时就当作已登录。默认二维码保存在私有临时目录，进程结束后删除；`--output <新文件>` 可另存 PNG。登录会话及 Cookie 不会出现在事件中，不要转发或输出其内容。

若出现 `account_confirmation_required`，根据用户要求和上下文核对事件中的账号；确有必要时询问用户。确认后向进程标准输入发送一行 `{"confirmUserId":"事件中的用户ID"}`，不匹配或取消时停止。旧账号已知时可在开始前传入 `--expect-user-id`；如果飞书要求选择账号或其他验证，说明情况并使用官方网页登录。`login-qr` 需要 Unix 文件权限，受限代理和系统用户委托不可用。

在 macOS Chrome 上，优先运行 `larkmate login`；命令会打开飞书网页登录页面，用户按页面提示打开或扫码登录后，CLI 验证账号并导入凭据。指定浏览器配置用 `--profile 'Profile 2'`；只输出链接、不打开浏览器用 `--no-open`。旧凭据已过期且无法确认原账号时，先核对命令返回的浏览器账号，再用 `--expect-user-id <用户ID>` 重试。已保存的账号 ID 与浏览器账号不一致时，命令拒绝覆盖。该流程需要当前 Chrome 配置可用及 Node.js 的 `node:sqlite` 支持。

在支持 Unix 文件权限的系统上，`larkmate auth-refresh` 验证当前账号并保存服务端返回的更新 Cookie；`larkmate auth-keepalive` 可按需启动定时刷新，默认 30 分钟，用 Ctrl+C 停止。添加 `--recover-from-chrome` 时，认证过期会尝试从同一账号已登录的 macOS Chrome 恢复；浏览器也已退出或账号不匹配时仍需处理登录。它们不能保证登录永久有效；飞书或企业要求重新登录、账号失效或权限不足时应停止并重新处理，不尝试绕过。定时刷新不会自动启动或注册后台服务。

需要单独检查 Chrome 登录态时，可以使用本 Skill 的 `scripts/chrome-login-macos.mjs`。它只读取所选 Chrome 配置中飞书域名的 Cookie，通过系统钥匙串解密，在私有临时目录使用 `larkmate status` 验证，并只输出账户 ID 和名称。旧版 Node、其他浏览器或其他系统可按安装文档手动配置。

1. 执行 `node <本 Skill 目录>/scripts/chrome-login-macos.mjs` 验证 Chrome 默认配置。其他 Chrome 配置可加 `--profile 'Profile 2'`，仅检查用户选定的配置。
2. 对照用户指定的账号或已有上下文确认返回的账户；无法确定时先向用户确认。验证通过且账号匹配后，执行 `node <本 Skill 目录>/scripts/chrome-login-macos.mjs --apply --expect-user-id <返回的用户ID>`；使用其他配置时同样传入 `--profile`。脚本会再次验证账号，再原子更新当前用户的 LarkMate 凭据文件。
3. 运行 `larkmate status` 检查，随后继续用户原先请求的操作。若此前写操作的结果不确定，先查询实际状态，避免重复发送或修改。

不要打印 Cookie、密钥或数据库记录，不把它们放进聊天、命令参数或日志。不要绕过钥匙串、系统账户、浏览器或代理的访问限制；脚本无法读取、解密或验证时，保留现有凭据，说明具体阻碍并引导用户按 [安装文档](https://github.com/NWYLZW/larkmate/blob/main/INSTALL.md) 本地配置。验证时使用的临时凭据正常结束会删除；异常终止后，如有该脚本遗留的私有临时目录，应由当前用户检查并清理。
