# XHS Data Helper

XHS Data Helper 是一个开源的 Chrome Manifest V3 扩展，用于在小红书网页中采集当前可见的笔记、评论、博主资料和搜索下拉词，并导出为本地文件。

扩展不需要额外账号，不会把采集结果上传到远端服务。数据暂存在浏览器会话中，最终由用户主动下载到本地。

## 功能

- 采集发现页或搜索页中的笔记
- 采集笔记正文、图片链接、视频链接和评论
- 采集博主资料及其公开笔记
- 采集搜索下拉词
- 通过页面内按钮、悬浮球或 Chrome 侧边栏发起操作
- 在侧边栏中选择、删除、清空和恢复暂存数据
- 导出 ZIP、JSON、Markdown 或 TXT
- 单独下载一篇笔记的图片和视频

## 安装

当前仓库没有构建步骤，可以直接加载源码：

1. 下载或克隆本仓库。
2. 在 Chrome 地址栏打开 `chrome://extensions/`。
3. 打开右上角的「开发者模式」。
4. 点击「加载已解压的扩展程序」。
5. 选择本仓库根目录。

代码更新后，需要在扩展管理页点击「重新加载」。已打开的小红书页面也需要刷新，旧页面中的 Content Script 不会自动替换。

## 使用

1. 打开 `https://www.xiaohongshu.com/`。
2. 进入发现页、搜索页、笔记详情页或博主主页。
3. 使用页面内采集按钮或悬浮球选择采集内容。
4. 点击扩展图标打开侧边栏。
5. 检查中转站中的数据，选择需要保留的条目。
6. 点击底部导出按钮，选择文件格式并下载。

中转站使用 `chrome.storage.session`，浏览器会话结束后数据会被清空。重要数据应及时导出。

## 导出格式

| 格式 | 内容 | 适用场景 |
| --- | --- | --- |
| ZIP | `data.json`、笔记 Markdown、博主 Markdown、下拉词 TXT 和说明文件 | 归档或一次保存多种内容 |
| JSON | 完整结构化数据 | 程序处理、数据分析 |
| Markdown | 合并后的可读文档 | 阅读、整理、导入笔记工具 |
| TXT | 精简纯文本 | 快速查看、复制 |

批量导出中的图片和视频以原始链接保存。单篇笔记的媒体下载会尝试获取文件并打包为 ZIP，下载结果仍受原始链接有效期、网络状态和小红书访问策略影响。

## 数据与隐私

- 扩展只匹配小红书及其静态资源域名。
- 扩展没有登录、账号同步或远端推送功能。
- 采集数据保存在 `chrome.storage.session`，采集数量设置和悬浮球位置保存在 `chrome.storage.local`。
- 本地导出通过 Chrome 下载 API 完成。
- 扩展不会绕过登录、访问控制或平台风控。

请只处理你有权访问和保存的内容，并遵守小红书的服务条款、适用法律及内容作者的权利。不要将本项目用于批量骚扰、身份画像、未经授权的数据转售或规避平台限制。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `activeTab` | 识别并操作当前小红书标签页 |
| `storage` | 保存会话数据、采集设置和界面状态 |
| `downloads` | 导出数据并下载图片或视频 |
| `sidePanel` | 提供数据管理和导出界面 |
| `tabs` | 识别页面类型、切换页面并向 Content Script 发送消息 |

`host_permissions` 仅包含：

- `https://www.xiaohongshu.com/*`
- `https://edith.xiaohongshu.com/*`
- `https://*.xhscdn.com/*`
- `https://ci.xiaohongshu.com/*`

## 项目结构

```text
.
├── background/
│   ├── service-worker.js    # 消息路由、采集会话和下载代理
│   ├── data-manager.js      # 按标签页管理原始采集数据
│   └── mid-station.js       # 管理用户主动采集的会话数据
├── content/
│   ├── interceptor.js       # 在页面主环境中观察接口响应
│   ├── extractor.js         # 解析并转发采集数据
│   ├── active-collector.js  # 主动采集与滚动控制
│   ├── inline-buttons.js    # 页面内采集按钮
│   ├── floatball.js         # 悬浮球和快捷面板
│   └── processors/          # 不同接口数据的解析策略
├── sidepanel/
│   ├── sidepanel.html       # 侧边栏页面
│   ├── sidepanel.js         # 界面状态和交互
│   ├── sidepanel.css        # Claude Cream 视觉样式
│   └── save-manager.js      # ZIP、JSON、Markdown、TXT 导出
├── icons/                   # 扩展图标
├── lib/jszip.min.js         # ZIP 生成依赖
└── manifest.json
```

## 开发

项目使用原生 JavaScript、HTML 和 CSS，不依赖打包器。修改前请先阅读 [AGENTS.md](AGENTS.md)，使用 Claude Code 时再阅读 [CLAUDE.md](CLAUDE.md)。

提交前至少运行：

```bash
node --check background/service-worker.js
node --check content/active-collector.js
node --check content/floatball.js
node --check content/inline-buttons.js
node --check sidepanel/sidepanel.js
node --check sidepanel/save-manager.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"
```

涉及界面改动时，还需要在 Chrome 中验证侧边栏、页面内按钮和悬浮球。涉及采集逻辑时，应在对应页面类型上手动验证，并检查扩展 Service Worker 和页面控制台。

## 贡献

提交 Issue 时请说明：

- 出现问题的页面类型和 URL 结构，分享前删除个人参数
- Chrome 版本和扩展版本
- 可重复的操作步骤
- 控制台错误，分享前删除 Cookie、Token 和个人数据
- 预期结果与实际结果

Pull Request 应保持改动聚焦，不要顺带重构无关模块。新增采集类型时，需要同步更新解析器、Service Worker 路由、侧边栏展示、导出内容和文档。

## 已知边界

- 小红书接口和 DOM 结构变化可能导致部分采集入口失效。
- 自动滚动可能触发平台限流，应使用较小的采集数量并分批执行。
- 媒体链接可能过期，批量导出不保证链接长期可访问。
- 当前仓库没有自动化测试、CI、发布脚本或打包流程。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。你可以使用、复制、修改和分发本项目，但需要保留原始版权声明和许可证文本。
