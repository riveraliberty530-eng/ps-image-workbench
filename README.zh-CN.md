[English](README.md) | [简体中文](README.zh-CN.md)

# PS 图像工作台（Grok 公开版）

Windows x64 上的 Photoshop 图像工作台。面板和早期独立客户端通过 OpenAI 兼容接口调用模型。这一版把 [xAI Grok](https://docs.x.ai) 作为推荐服务商：地址使用公开的 `https://api.x.ai/v1`，API Key 只保存在使用者自己的电脑上。

当前源码对应 Public 1.3.0。仓库里是可运行的源码，不附带安装包。

## 连接 Grok

1. 在 [xAI 控制台](https://console.x.ai) 创建自己的 API Key。
2. 打开面板的服务商设置，点击「填入 Grok」，或手动填写：
   - API 地址：`https://api.x.ai/v1`
   - 文本模型：`grok-4.7`
   - 生图模型：`grok-imagine-image-2.0`
3. Key 经 Windows DPAPI 加密后保存在当前用户目录。不要把 Key 写进仓库、截图或问题反馈。

面板使用 `/v1/chat/completions` 做文本和识图，使用 `/v1/images/generations` 或 `/v1/images/edits` 做生图。模型目录来自 `/v1/models`。如果账号里的模型 ID 有变化，以目录返回的名称为准。

新建配置的默认地址就是 Grok，但密钥为空，未填写 Key 时不会发出请求。

## 这个仓库不包含

- API Key、密码、会员 HMAC、服务器地址和试用账号
- Windows 安装包、升级器和签名私钥
- 本机试用数据、会话备份、验收截图和另一产品的代码摘录

`tests/provider-connect.test.mjs` 在运行时用 OpenSSL 生成一张只信任 `127.0.0.1` 的临时证书，仓库里不保存这张私钥。

## 本地开发

需要 Node.js 22 或更高版本。在仓库根目录执行：

```powershell
npm test
npm start
```

`npm start` 打开早期独立浏览器客户端。Photoshop 面板从「窗口 → 扩展功能」或「扩展（旧版）」进入，开发时也可以运行 `node tools/preview-panel.mjs` 做本机预览。真实图层写入需要在 Photoshop 里验收。

源码入口和打包边界见[开发交接](HANDOFF.md)。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `server.mjs`、`panel-server.mjs`、`account-server.mjs` | 三个入口：独立客户端、Photoshop 面板、账号服务 |
| `lib/`、`ui/`、`panel/` | 工作台逻辑、页面和 CEP 扩展 |
| `tests/`、`tools/` | 自动化测试和本机预览 |
| `membership/`、`platform-gateway/` | 会员服务和多上游网关。地址与密钥由部署者自己填写 |
| `packaging/` | 安装包脚本。公开仓库不附带 EXE |
| `skills/psd-layer-split/` | 把扁平图片拆成分层 PSD 的独立脚本 |

后续其他项目会各自使用单独仓库，不放进这个目录。

## 功能概览

- Photoshop 20.x–28.x 面板：快捷动作、参考图、设计 Agent、图层检查和套系排版。
- 最多 64 个 OpenAI 兼容服务商。生图和文本可以分别选择服务商。
- 分层分析、提示词模板（CSV / XLSX）、模型能力校验和会员锁址模式。
- 会员部署示例里的接口地址留空，上线前由运营者填入自己的 HTTPS 地址。

## 维护

公开版和本机完整工作目录是两份文件。给公开仓库提交前确认没有 `.env`、`*.pem`、`*.key`、`hmac.key`、`providers.json` 以及真实服务器地址。安装包和本机数据留在原工作目录，不要推进这个仓库。
