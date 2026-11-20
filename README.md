<p align="center">
  <img src="docs/images/xhs-data-helper-banner.png" alt="XHS Data Helper：本地优先的小红书公开内容采集与导出工具" width="1200">
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Extension-29271d?logo=googlechrome&logoColor=white" alt="Chrome Extension">
  <img src="https://img.shields.io/badge/Manifest-V3-b7791f" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Version-1.0.1-29271d" alt="Version 1.0.1">
  <img src="https://img.shields.io/badge/Local--first-数据不上传-b7791f" alt="Local-first，数据不上传">
  <img src="https://img.shields.io/badge/JavaScript-Vanilla-29271d?logo=javascript&logoColor=white" alt="Vanilla JavaScript">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-b7791f" alt="MIT License"></a>
</p>

XHS Data Helper 是一个本地优先的 Chrome Manifest V3 扩展，用于采集用户在小红书网页中主动选择的公开内容，并导出为本地文件。

扩展不提供独立登录，直接使用当前浏览器中已经登录的小红书账号。扩展不提供远端同步，也不会把采集结果上传到第三方服务。数据暂存在当前浏览器会话中，只有用户主动操作时才会写入中转站或下载到本地。

> [!IMPORTANT]
> 本项目是独立开发的开源工具，与小红书及其关联公司无关，也未获得其认可或授权。请只处理你有权访问、保存和使用的内容。

## 功能概览

| 能力 | 说明 |
| --- | --- |
| 笔记采集 | 采集发现页、搜索页和博主主页中的公开笔记；搜索页支持按当前标签和筛选结果采集 |
| 详情与评论 | 采集笔记正文、媒体链接和一级评论 |
| 博主资料 | 采集公开的博主资料及其笔记列表 |
| 搜索用户 | 采集用户搜索结果卡片中的公开摘要 |
| 搜索下拉词 | 保存搜索框返回的公开联想词 |
| 主动采集 | 通过页面按钮、悬浮球或 Chrome 侧边栏发起任务 |
| 会话中转站 | 选择、删除、清空和撤销删除当前会话中的条目 |
| 本地导出 | 导出 ZIP、JSON、Markdown 或 TXT |
| 媒体下载 | 将单篇笔记的可访问图片和视频打包为 ZIP |

## 设计原则

- **本地优先**：采集结果保存在 `chrome.storage.session`，扩展不提供远端数据服务。
- **用户主动触发**：只有有效的采集会话可以把数据写入中转站。
- **最小权限**：权限和可访问域名仅用于当前采集、侧边栏和下载流程。
- **不绕过平台限制**：项目不会绕过登录、验证码、访问控制、风控或平台限流。
- **原始字段可追溯**：批量导出保留结构化数据，不静默丢弃原始字段。

## 支持的页面

- 小红书发现页
- 搜索结果页
- 笔记详情页
- 博主主页

小红书的页面结构和接口可能随时变化。某个入口失效时，请先在 [Issues](https://github.com/kakarrot-dev/xhs-local-exporter/issues) 中搜索已有报告。

## 效果展示

### 博主主页识别

扩展会识别当前博主和页面类型，并在侧边栏显示可采集的数据范围。

![XHS Data Helper 在博主主页上的空中转站状态](docs/screenshots/profile-page-empty-state.png)

### 数据采集与中转站

采集完成后，笔记和博主资料会按类型进入会话中转站，可逐项选择、删除或统一导出。

![XHS Data Helper 在博主主页上采集笔记和博主资料](docs/screenshots/profile-page-collected-data.png)

### 搜索结果采集

在搜索结果页中，切换「全部」「图文」「视频」或设置筛选条件后，可采集当前已加载的笔记结果；切换到「用户」后，可采集当前已加载的用户卡片摘要。用户摘要包含卡片上可用的昵称、小红书号、粉丝数和笔记数，具体字段取决于页面展示；它不是博主主页的完整资料。用户摘要采集使用博主笔记数量设置作为上限。

![XHS Data Helper 在搜索结果页采集笔记](docs/screenshots/search-page-collected-data.png)

## 安装

仓库使用原生 JavaScript、HTML 和 CSS，没有构建步骤，可以直接加载源码。

1. 克隆仓库：

   ```bash
   git clone https://github.com/kakarrot-dev/xhs-local-exporter.git
   ```

2. 在 Chrome 地址栏打开 `chrome://extensions/`。
3. 打开右上角的「开发者模式」。
4. 点击「加载已解压的扩展程序」。
5. 选择克隆后的 `xhs-local-exporter` 目录。

更新代码后，需要在扩展管理页点击「重新加载」，并刷新已经打开的小红书页面。旧页面中的 Content Script 不会自动替换。

## 使用方法

1. 登录并打开 `https://www.xiaohongshu.com/`。
2. 进入受支持的页面。
3. 使用页面内采集按钮、悬浮球或侧边栏选择采集内容。
4. 在侧边栏查看任务进度；需要中途结束时点击「停止采集」。完成后检查中转站里的条目。博主主页采集按实际入库的笔记计数，页面提供的笔记不足时会提示实际数量。
5. 选择需要保留的内容，然后导出所需格式。

> [!WARNING]
> 扩展使用当前浏览器中已经登录的小红书账号。短时间内连续滚动、频繁点击或大量采集可能触发平台风控，导致访问受限、要求验证，严重时可能封禁账号。请使用较小的采集数量，分批操作并留出间隔；出现验证码、访问异常或风控提示时，应立即停止采集，不要反复重试。

中转站使用 `chrome.storage.session`。浏览器会话结束后，暂存数据可能被清除，请及时导出重要内容。

## 导出格式

| 格式 | 内容 | 适用场景 |
| --- | --- | --- |
| ZIP | `data.json`、笔记 Markdown、博主 Markdown、下拉词 TXT 和说明文件 | 完整归档 |
| JSON | 完整结构化数据 | 程序处理和数据分析 |
| Markdown | 合并后的可读文档 | 阅读、整理和导入笔记工具 |
| TXT | 精简纯文本 | 快速查看和复制 |

批量导出会把图片和视频保存为原始链接。单篇笔记的媒体下载会尝试获取文件并打包为 ZIP，结果仍受链接有效期、网络状态和小红书访问策略影响。

## 数据流与隐私

```text
小红书页面响应
  -> 页面接口观察与解析
  -> 按标签页保存原始数据
  -> 用户主动发起采集
  -> 浏览器会话中转站
  -> 用户选择导出格式
  -> Chrome 下载到本地

搜索用户卡片 -> 用户主动采集页面摘要 -> 浏览器会话中转站
```

- 扩展没有独立登录、账号同步、Token 同步或远端推送功能。
- 扩展不会加入遥测、分析、广告或后台上传。
- Cookie、Token、请求头和其他认证信息不会写入日志或导出文件。
- 采集结果保存在 `chrome.storage.session`。
- 采集数量设置和悬浮球位置保存在 `chrome.storage.local`。
- 文件通过 Chrome Downloads API 下载到用户本地。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `activeTab` | 识别并操作当前小红书标签页 |
| `storage` | 保存会话数据、采集设置和界面状态 |
| `downloads` | 导出数据并下载可访问的图片或视频 |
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
│   ├── processors/          # 不同接口数据的解析策略
│   ├── interceptor.js       # 在页面主环境中观察接口响应
│   ├── extractor.js         # 解析并转发采集数据
│   ├── active-collector.js  # 主动采集与滚动控制
│   ├── inline-buttons.js    # 页面内采集按钮
│   └── floatball.js         # 悬浮球和快捷面板
├── sidepanel/
│   ├── sidepanel.html       # 侧边栏页面
│   ├── sidepanel.js         # 界面状态和交互
│   ├── sidepanel.css        # Claude Cream 视觉样式
│   └── save-manager.js      # 本地文件生成
├── docs/
│   ├── images/              # README 品牌素材
│   └── screenshots/         # 功能效果截图
├── icons/                   # Chrome 扩展图标
├── lib/jszip.min.js         # ZIP 生成依赖
└── manifest.json
```

## 本地开发

项目不依赖打包器。修改前请阅读 [AGENTS.md](AGENTS.md)，使用 Claude Code 时再阅读 [CLAUDE.md](CLAUDE.md)。

提交前至少运行以下静态检查：

```bash
node --check background/service-worker.js
node --check content/interceptor.js
node --check content/active-collector.js
node --check content/extractor.js
node --check content/floatball.js
node --check content/inline-buttons.js
node --check sidepanel/sidepanel.js
node --check sidepanel/save-manager.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"
node --test tests/*.test.js
```

静态语法检查不能代替浏览器验证。涉及界面、采集或导出的改动，还需要在真实 Chrome 环境中检查对应页面、侧边栏、Service Worker 和下载文件。

## 贡献

Issue 应包含：

- 出现问题的页面类型和 URL 结构，分享前删除个人参数
- Chrome 版本和扩展版本
- 可重复的操作步骤
- 预期结果与实际结果
- 已移除 Cookie、Token 和个人数据的控制台错误

Pull Request 应保持改动聚焦，不要顺带重构无关模块。新增采集类型时，需要同时完成解析、消息路由、会话存储、侧边栏展示、导出和文档更新。

- [提交问题](https://github.com/kakarrot-dev/xhs-local-exporter/issues/new)
- [查看 Pull Requests](https://github.com/kakarrot-dev/xhs-local-exporter/pulls)

## 已知限制

- 小红书接口或 DOM 变化可能导致部分采集入口失效。
- 自动滚动可能触发平台限流，建议使用较小数量并分批采集。
- 媒体链接可能过期，批量导出不能保证链接长期可访问。
- 扩展不会绕过登录、验证码、权限或地域限制。
- 回归测试覆盖首屏 SSR 提取、博主笔记分页与去重，以及采集进度和消息处理，尚无 CI、发布脚本或 Chrome Web Store 安装包。

## 负责任地使用

使用者需要自行确认对目标内容拥有合法访问、保存和处理权限，并遵守小红书服务条款、适用法律及内容作者的权利。请勿将本项目用于批量骚扰、身份画像、未经授权的数据转售、规避平台限制或其他侵犯他人权益的行为。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。你可以使用、复制、修改、合并、发布和分发本软件，也可以用于商业用途，但必须在软件副本或主要部分中保留原始版权声明和许可声明。

软件按“原样”提供，不附带任何明示或默示担保。完整条款以 [LICENSE](LICENSE) 中的英文原文为准。

Copyright © 2026 [kakarrot-dev](https://github.com/kakarrot-dev)
