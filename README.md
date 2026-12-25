# Claude 微信助手

用手机微信指挥自己电脑上的 Claude Code。这是一个[扶摇微信管理平台](https://fuyaobot.com)的应用：大号登在扶摇里，手机发“文件传输助手”，电脑上的 Claude 做完，把结果发回同一个聊天。

- 要花几步的事先发计划清单，有新进展就报，随时发“进度”能查
- 图片、文件、视频画面、链接、聊天记录都能看，也能把文件发回手机
- 改文件、跑命令前先在微信里问你，回复“同意”才做
- 自己的小号和指定的群也能用，每个聊天各聊各的
- 能换模型：Claude、WorkBuddy，或 DeepSeek、Kimi 这类自定义 API；正在用的用不了时，可以设成自动换一个

当前版本 2.6.1。

## 需要

- Windows 10 或 11，装好扶摇客户端 1.2.27 或更新，到官网下载：<https://fuyaobot.com>
- Node.js 24（开发和测试用的就是这个版本）
- 装好并登录 Claude Code

扶摇靠注入微信工作，有封号风险，自己决定要不要用。

## 打包和安装

在项目文件夹里打开 PowerShell：

```powershell
& .\build.cmd
```

生成 `dist\claude-wechat.zip`，再按 [安装步骤.md](安装步骤.md) 装到扶摇里。

## 文件

| 位置 | 内容 |
|---|---|
| `src/bot.js` | 主程序 |
| `src/formats.js` | 自定义模型的接口格式转换 |
| `src/ui.html` | 设置页 |
| `src/launcher.cs` | 启动器 |
| `test/run.js` | 模拟测试，`node test/run.js live` 只跑一组 |
| [安装步骤.md](安装步骤.md) | 安装和使用说明 |
| [上架资料.md](上架资料.md) | 介绍、权限说明和更新日志 |

测试用假的微信网关，但会调用真的 Claude，要花额度；里面的 Claude Code 路径是写死的，换电脑要改。
