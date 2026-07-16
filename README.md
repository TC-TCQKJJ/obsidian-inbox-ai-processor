# 收件箱 AI 初筛

为 Obsidian 收件箱中的新笔记生成结构化 AI 初筛建议，帮助你判断内容应进入项目、领域、经验卡片、资料仓库，还是归档。分类只有在你勾选确认后才会真正移动文件。

> 本项目由小楼开发。它可以处理 Share to Save 或任意其他工具写入的 Markdown 笔记；Share to Save 不属于本项目，也不包含在本仓库中。

## 功能

- 监听指定收件箱目录中的新 Markdown 笔记。
- 提炼核心判断、机制、适用场景、触发信号、证据和待验证问题。
- 在原笔记中写入可审阅的 AI 建议块。
- 等待用户勾选“我已确认这个分类”后再移动文件。
- 对适合沉淀的内容生成独立经验卡片。
- 支持自定义收件箱、整理目标、归档和经验卡片目录。

## 安装

```powershell
git clone https://github.com/TC-TCQKJJ/obsidian-inbox-ai-processor.git
cd obsidian-inbox-ai-processor
npm ci
npm run build
```

把 `main.js` 和 `manifest.json` 复制到：

```text
<你的 Vault>/.obsidian/plugins/inbox-ai-processor/
```

然后在 Obsidian 的“第三方插件”设置中启用“收件箱 AI 初筛”。

## 设置

1. 填写 DeepSeek API Key。
2. 按自己的 Vault 结构设置收件箱、整理目标、归档和经验卡片目录。
3. 根据上游采集工具的写入速度设置等待秒数。
4. 开启自动处理，或运行命令“AI 初筛当前收件箱笔记”。

默认 API 地址为 `https://api.deepseek.com/chat/completions`，默认模型为 `deepseek-v4-flash`。API 地址可在设置中修改。

## 隐私与网络披露

- 插件不含遥测、广告或用户追踪。
- 插件会读取所配置收件箱内的笔记，并在用户确认后创建或移动 Markdown 文件。
- 为生成建议，插件会把笔记正文和提示词发送到设置中的 API URL。
- API Key 只保存在当前 Vault 的插件配置 `data.json` 中，不会写入笔记或提交到仓库。
- 使用第三方 AI 服务前，请确认笔记内容适合发送给该服务，并阅读对应服务的隐私政策。

## 开发与发布

```powershell
npm ci
npm run check
npm run build
```

GitHub Release 的标签必须与 `manifest.json` 中的版本完全一致，并附带 `main.js` 和 `manifest.json`。

## License

MIT
