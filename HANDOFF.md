# 公开版开发交接

这是 Photoshop 图像工作台 Public 1.3.0 的 Grok 公开版。默认模型地址是 `https://api.x.ai/v1`，密钥留空。本文件只说明源码入口，不记录本机路径、安装包或服务器。

## 按任务找源码

| 要改什么 | 从哪里开始 | 就近验证 |
| --- | --- | --- |
| Photoshop 菜单、启动、连接 | [CEP 清单](panel/CSXS/manifest.xml) → [启动页](panel/startup.js) → [服务启动器](panel/start-service.mjs) → [面板服务](panel-server.mjs) | [面板生命周期](tests/panel-lifecycle.test.mjs) |
| 创作框与设计指令 | [输入](ui/panel-ime.js)、[页面](ui/panel.html)、[交互](ui/panel.js)、[Agent 表单](ui/panel-agent.js) | [输入回归](tests/panel-drafts.test.mjs) · [Agent 面板](tests/panel-agent.test.mjs) |
| API、图像任务、Grok 默认地址 | [路由](server.mjs)、[任务队列](lib/jobs.mjs)、[模型适配](lib/providers.mjs)、[默认配置](lib/settings.mjs) | [生成流程](tests/panel-generation.test.mjs) · [模型目录](tests/model-catalog.test.mjs) |
| 图层拆分、写词与模板 | [分层](lib/layered-split.mjs)、[写词](lib/prompt-writing.mjs)、[模板](lib/prompt-templates.mjs) | [分层测试](tests/layered-split.test.mjs) · [写词与模板](tests/prompt-workflow.test.mjs) |
| 账号与会员 | [账号服务](account-server.mjs)、[会员](lib/membership.mjs)、[部署示例](membership/deploy/membership.json) | [会员测试](tests/membership.test.mjs) |
| Agent 决策 | [设计循环](lib/design-agent.mjs)、[工具路由](lib/design-routing.mjs) | [设计决策](tests/design-agent.test.mjs) |
| Photoshop 文档操作 | [工具参数](lib/ps-agent-tools.mjs)、[宿主](lib/photoshop.mjs)、[JSX](lib/ps-host.jsx) | [宿主兼容](tests/photoshop-compat.test.mjs) |

面板服务只监听本机。首选端口是 `43731`。`npm start` 打开早期独立客户端，默认端口 `43729`。

## 本地命令

在仓库根目录使用 Node.js 22 或更高版本：

```powershell
npm test
node tools/preview-panel.mjs
```

输入回归需要本机 Chrome 或 Edge。可以用 `PSWB_TEST_BROWSER` 指向浏览器可执行文件。

## 发版注意

面板版本取 `package.json` 的 `panelVersion`。发新版时同步 `panel/CSXS/manifest.xml` 的扩展版本。公开仓库不存放 EXE、ZIP 或签名私钥。构建脚本在 `packaging/`，Node、Inno Setup 和 Adobe 签名工具由维护者在自己的机器上提供。

会员示例配置 `membership/deploy/membership.json` 的 `lockedBaseUrl` 必须保持为空，或者只填维护者自己的 HTTPS 地址，不能写回个人中转地址。网关部署脚本从 `PSWB_PUBLIC_ORIGIN`、`PSWB_DEPLOY_HOST` 和 `PSWB_PLATFORM_HOST` 读取目标，仓库里不保存这些值。

## 公开仓库约定

每个项目单独一个仓库。公开仓库只保留源码和说明，根目录放 README。密钥、安装包、本机数据和服务器地址留在原工作目录。不要把多个项目的文件叠进同一个仓库。
