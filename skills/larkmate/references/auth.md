# 登录态与恢复

先运行 `larkmate status`。受限代理和系统用户委托应先检查各自的授权，不读取浏览器 Cookie、不切换账号，也不把 `POLICY_DENIED` 当成登录过期。仅在当前用户的直连模式下，根据用户的登录或修复请求处理凭据；`authenticate` 返回 401 或 `AUTH_FAILED` 时可尝试恢复。单个资源无权限、网络故障或写入结果不确定不等同于登录过期。

macOS 上，如果用户已在 Chrome 登录飞书，可以使用本 Skill 的 `scripts/chrome-login-macos.mjs`。它只读取所选 Chrome 配置中飞书域名的 Cookie，通过系统钥匙串解密，在私有临时目录使用 `larkmate status` 验证，并只输出账户 ID 和名称。脚本需要 `node:sqlite` 支持；旧版 Node、其他浏览器或其他系统可按安装文档手动配置。

1. 执行 `node <本 Skill 目录>/scripts/chrome-login-macos.mjs` 验证 Chrome 默认配置。其他 Chrome 配置可加 `--profile 'Profile 2'`，仅检查用户选定的配置。
2. 对照用户指定的账号或已有上下文确认返回的账户；无法确定时先向用户确认。验证通过且账号匹配后，执行 `node <本 Skill 目录>/scripts/chrome-login-macos.mjs --apply --expect-user-id <返回的用户ID>`；使用其他配置时同样传入 `--profile`。脚本会再次验证账号，再原子更新当前用户的 LarkMate 凭据文件。
3. 运行 `larkmate status` 检查，随后继续用户原先请求的操作。若此前写操作的结果不确定，先查询实际状态，避免重复发送或修改。

不要打印 Cookie、密钥或数据库记录，不把它们放进聊天、命令参数或日志。不要绕过钥匙串、系统账户、浏览器或代理的访问限制；脚本无法读取、解密或验证时，保留现有凭据，说明具体阻碍并引导用户按 [安装文档](https://github.com/NWYLZW/larkmate/blob/main/INSTALL.md) 本地配置。验证时使用的临时凭据正常结束会删除；异常终止后，如有该脚本遗留的私有临时目录，应由当前用户检查并清理。
