---
name: larkmate
description: 使用 LarkMate 以当前飞书网页版用户身份管理会话、搜索、监听与操作消息、收发文件及图片、管理群组、飞书任务和日历，以及查询录制妙记、申请访问权限和导出文字记录。当用户要求使用 LarkMate 或需要执行上述个人飞书操作时使用；不负责飞书文档。
---

# LarkMate

使用 `larkmate` 操作当前用户可访问的飞书数据。它使用自己的网页 Cookie，不依赖 Lark CLI 或应用身份。命令和选项以 `larkmate --help`、`larkmate <命令> --help` 为准；尚未安装时参照 LarkMate 项目的 `INSTALL.md`。不要输出、索取或粘贴 Cookie。

若运行环境提供 `LARKMATE_BROKER` 和 `LARKMATE_BROKER_TOKEN_FILE`，使用受限代理并先执行 `larkmate broker-info`。错误码或导出错误的 `cause` 为 `POLICY_DENIED` 时，不尝试绕过或读取 Cookie；由代理所有者调整授权。账号隔离、策略和可用命令见 [Agent 权限委托指南](https://github.com/NWYLZW/larkmate/blob/main/docs/agent-broker.md)。

若环境提供 `LARKMATE_DELEGATE_OWNER` 和 `LARKMATE_DELEGATE_LAUNCHER`，使用系统用户委托并先执行 `larkmate delegate-info`。权限未预先开放时调用可能等待所有者审批；拒绝或失败时不尝试绕过。不要同时配置委托和本地代理，部署见 [系统用户权限委托](https://github.com/NWYLZW/larkmate/blob/main/docs/os-delegation.md)。

部署者可以为系统用户或 API key 指定不同的飞书账号。受限调用方只能使用分配的账号，不要读取其他账号的 Cookie 或尝试自行切换身份；具体配置见下方的 API 服务与授权指南。

根据任务读取所需参考：

- 登录配置或恢复过期登录态： [登录态与恢复](references/auth.md)。
- 查找会话、搜索与导出消息、获取链接、下载资源，以及管理会话状态和标签： [会话与消息](references/chats.md)。
- 全局或按会话监听、本地事件服务及脚本触发规则： [消息监听](references/listen.md)。
- 配置 API 服务、API key 及受限订阅权限： [API 服务与授权](https://github.com/NWYLZW/larkmate/blob/main/docs/api-service.md)。
- 发送与管理消息、文件、图片、表情和收藏，管理群组及成员： [发送与群组](references/writes.md)。
- 查询和管理飞书任务、任务视图及成员： [飞书任务](references/tasks.md)。
- 查询和管理日历、日程及邀请： [日历与日程](references/calendar.md)。
- 查找录制妙记、导出文字记录、查询或申请访问权限： [录制妙记](references/minutes.md)。

命令输出 JSON：成功为 `ok: true`，失败为 `ok: false`，检查退出码和错误信息。飞书网页客户端数字 ID 与开放平台 ID 不同；按实际查询结果选定对象，名称相近时先消歧。列表和搜索有分页或扫描范围，无法读取的内容、缺失结果和权限错误应如实说明。

直连时若命令报告 `recovery.kind: login_required` 或明确的登录过期，读取[登录态与恢复](references/auth.md)，结合用户已有授权和登录偏好处理，再继续原任务。

`chat-open` 会打开或创建私聊；发送、修改消息、表情、收藏、群组、会话状态、任务、日历及妙记权限申请等命令也会修改数据，请按用户的实际意图操作。写入返回 `EFFECT_UNKNOWN`、`submitted_unconfirmed` 或部分成功时，先查询实际状态，避免重复提交。不要将消息已发送当作对方已读。
