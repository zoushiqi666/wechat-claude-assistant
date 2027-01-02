# Claude 微信助手

用手机微信指挥自己电脑上的 Claude Code。这是一个[扶摇微信管理平台](https://fuyaobot.com)的应用：大号登在扶摇里，手机发“文件传输助手”，电脑上的 Claude 做完，把结果发回同一个聊天。

- 要花几步的事先发计划清单，有新进展就报，随时发“进度”能查
- 图片、文件、视频画面、链接、聊天记录都能看，也能把文件发回手机
- 改文件、跑命令前先在微信里问你，回复“同意”才做
- 自己的小号和指定的群也能用，每个聊天各聊各的
- 电脑上别的程序也能借它发通知，发给谁、半夜要不要攒着都能选
- 装有 Paseo 桌面版时，微信里的 Claude 对话会按好友备注名登记；在微信发“Paseo”看任务、查进度、回答问题、审批或开新任务
- 能把指定好友或群的消息转到另一个聊天，按发言人和关键词筛选，默认没有转发规则
- 空闲时自己整理记忆，能写进你的记忆文件夹，随时能撤
- 装了 [ChatVault](https://github.com/Popcornnnnnnnn/chatvault-mcp) 的，能查以前的聊天和朋友圈、列出还没回的消息、统计并导出聊天记录（网页、表格、笔记），默认关
- 防撤回、群关键词提醒、朋友圈提醒，都不经过 AI，不花额度
- 能换模型：Claude、WorkBuddy，或 DeepSeek、Kimi 这类自定义 API；正在用的用不了时，可以设成自动换一个

当前版本 **3.8.0**。Paseo 和 ChatVault 均为可选组件。应用已使用真实本机 Paseo、模拟微信网关和本机模拟 API 联调，未通过真实微信收发验收。

## 任务台

在设置页的「任务台」中管理 Paseo 任务、模型路由和限时屏幕共享。手机发“任务列表”查看，再发“暂停 1”“继续 1”“排队 1 你的要求”“取消 1”“任务模型 1”。“新对话”复用当前聊天的工作区；一次性工作可发“临时任务 整理目录”。具体说明见 [安装步骤](安装步骤.md)。

## Paseo 直连

在「AI 模型 → Paseo 直连」读取本机模型和可选思考强度。“跟随助手”使用下方选择的 Claude、WorkBuddy 或自定义 API；选用指定的 Paseo 模型时，下方配置留作独立备用。聊天专属模型优先。未连接时使用独立会话，不会重放已发给 Paseo 的任务。发“Paseo模型”看列表，“回电脑”打开当前任务。

接入基于 [Paseo 客户端 SDK](https://paseo.sh/docs/sdk.md)，先用桌面版 CLI 定位本机命名管道，再复用单个客户端连接。只向设置页返回模型目录、就绪状态、思考选项，不读取服务商密钥。自定义 API 通过本机 Claude Code 和助手的回环接口转发，助手需保持运行。

在手机的**文件传输助手**里发：

- `Paseo` 看任务，`项目 1` 看详情，`项目 1 把标题改短` 继续原任务，`新任务 整理本周会议记录` 单独开一个。
- 启用历史消息检索后，`统计 老周 30天` 看聊天统计，`导出 家人群 本月 表格` 收到 CSV。省略格式默认导出可搜索的 HTML 网页。
- 消息转发在「通知管理 → 消息转发」添加。Paseo 的同步、任务通知和历史消息检索在「高级设置」。

## 需要

- Windows 10 或 11，装好扶摇客户端 1.2.27 或更新，到官网下载：<https://fuyaobot.com>
- Node.js 24（开发和测试用的就是这个版本）
- 使用 [Paseo 桌面版](https://paseo.sh/download) 时启用所需的服务商。使用 Claude 会员或自定义 API 需安装 Claude Code。

扶摇靠注入微信工作，有封号风险，自己决定要不要用。

## 打包和安装

在项目文件夹里打开 PowerShell：

```powershell
npm.cmd ci --ignore-scripts
& .\build.cmd
```

生成 `dist\claude-wechat.zip`，再按 [安装步骤.md](安装步骤.md) 装到扶摇里。

## 文件

| 位置 | 内容 |
|---|---|
| `src/bot.js` | 主程序 |
| `src/desk.js` | 任务台、排队、状态与回执恢复 |
| `src/workbench.js` | 工作区复用、临时归档保护、状态订阅、模型路由与共享会话 |
| `src/paseo.js` | 直连、模型发现、任务绑定、命名管道与会话打开 |
| `build-sdk.cjs` | 构建时打包 SDK 及依赖声明，无需最终用户安装 npm 依赖 |
| `src/formats.js` | 自定义模型的接口格式转换 |
| `src/ui.html` | 设置页 |
| `src/launcher.cs` | 启动器 |
| `test/run.js` | 模拟测试，`node test/run.js live` 只跑一组 |
| [安装步骤.md](安装步骤.md) | 安装和使用说明 |
| [上架资料.md](上架资料.md) | 介绍、权限说明和更新日志 |

用例从 `dist/app` 启动，先打包。`node test/run.js paseo`、`node test/run.js paseoJobs`、`node test/run.js relay` 使用模拟网关和模拟 AI；`node test/run.js exports` 还需要本机 ChatVault 的演示数据库生成命令。以上四组不调用线上模型，不改真实 Paseo 任务。完整套件中另有调用真实 Claude 或 WorkBuddy 的用例。

单元回归：`npm.cmd test`。真实 Paseo 联调为单独的 `node test/run.js paseoLive`，需将 `WX_TEST_PIPE` 设为本机 `paseo status --json` 返回的 ownerEndpoint。此组使用本机模拟 API、独立临时工作目录和模拟微信，结束后检查并清理本组创建的临时项目。`node test/run.js share` 用模拟图片和微信网关验证本人通道，不采集电脑画面。
