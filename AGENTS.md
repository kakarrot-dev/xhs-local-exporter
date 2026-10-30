# AGENTS.md

本文件规定自动化代理在此仓库中的工作边界。所有修改都应以当前源码和 `manifest.json` 为事实来源。

## 项目目标

XHS Data Helper 是一个本地优先的 Chrome Manifest V3 扩展。它在小红书网页中采集用户主动选择的公开内容，暂存在浏览器会话中，并导出为本地文件。

以下边界必须保持：

- 不增加独立登录、账号体系、Token 同步或远端推送。
- 不新增遥测、分析、广告或后台上传。
- 不绕过小红书登录、权限、风控、验证码或访问限制。
- 不把 Cookie、Token、请求头或其他认证信息写入日志和导出文件。
- 不扩大 `host_permissions`，除非当前需求明确要求且有可验证的必要性。

## 架构

主要数据流：

```text
小红书页面响应
  -> content/interceptor.js
  -> content/extractor.js
  -> content/processors/*
  -> background/service-worker.js
  -> background/data-manager.js
  -> background/mid-station.js
  -> sidepanel/sidepanel.js
  -> sidepanel/save-manager.js
  -> 本地下载文件
```

模块责任：

- `content/interceptor.js` 只负责观察页面接口响应并通过页面消息传递数据。
- `content/processors/*` 只负责解析和标准化对应接口数据。
- `background/data-manager.js` 是按标签页原始数据的唯一管理入口。
- `background/mid-station.js` 是用户主动采集结果的唯一会话存储入口。
- `background/service-worker.js` 负责消息路由、采集会话、广播和下载代理。
- `content/active-collector.js` 负责主动滚动、任务生命周期和用户搜索结果的可见卡片摘要。
- `content/inline-buttons.js` 与 `content/floatball.js` 只提供页面内操作入口。
- `sidepanel/sidepanel.js` 负责界面状态，不直接修改后台存储。
- `sidepanel/save-manager.js` 负责本地文件生成，不承担采集逻辑。

## 修改原则

1. 修改前阅读目标文件、直接调用方和相关消息处理分支。
2. 优先修复责任边界和控制流根因，不为单个页面文案或选择器添加特例补丁。
3. 复用现有消息类型、数据结构、工具函数和 CSS 类名前缀。
4. 只改当前需求涉及的文件，不顺带格式化、移动或重构无关代码。
5. Content Script 注入的类名必须保留 `xhs-helper-` 前缀，避免污染宿主页面。
6. 不引入框架、打包器或依赖，除非现有原生方案无法满足已确认需求。
7. 不直接编辑 `lib/jszip.min.js`。
8. 删除功能时同时清理 manifest、消息路由、存储键、界面入口、文案和无用文件。

## 数据不变量

- `DataManager` 数据按 `tabId` 隔离。
- `MidStation` 数据全局共享，存储在 `chrome.storage.session`，条目按时间倒序。
- `MidStationItem.type` 只能是 `note`、`creator` 或 `keyword`。
- 条目 ID 由类型和平台原生 ID 构成，写入前必须去重。
- 只有用户主动触发的有效采集会话可以写入中转站。
- 删除操作应保留现有撤销能力。
- 批量导出不得静默丢弃原始字段。

## 消息与异步代码

- 新增或修改消息类型时，检查发送端、Service Worker 分支、接收端和错误响应。
- MV3 Service Worker 会随时重启，不要依赖未持久化的长期全局状态。
- Content Script 必须处理 `Extension context invalidated`，扩展重载后应静默停止旧脚本。
- 长任务需要可停止、可超时，并向侧边栏报告明确的进度或终态；侧边栏停止按钮必须指向任务来源标签页。
- 不用空的 `catch` 隐藏需要用户处理的失败；预期生命周期错误可以静默处理，但应在代码中说明原因。

## 页面采集

- 小红书 DOM 和接口均可能变化。先复现并确认失效层级，再修改选择器或解析器。
- `MutationObserver` 不得无节制地扫描整个 `document.body`，应限定范围并节流。
- 页面按钮必须防止重复注入。
- 自动滚动应遵守现有数量、间隔、停止和风控边界。
- 新采集类型必须补齐解析、入库、展示和导出，不得只实现入口按钮。
- 搜索结果采集以点击时当前筛选下的可见卡片为范围；用户结果仅保存卡片公开摘要并标记来源，不能包含链接认证参数或覆盖已采集的完整字段。

## 界面规范

- 视觉来源是 Claude Cream 色系，侧边栏 token 定义在 `sidepanel/sidepanel.css`。
- 主色使用琥珀 `#b7791f`，正文使用炭灰 `#29271d`，画布使用暖象牙 `#f5f3e9`。
- 页面注入按钮和悬浮球应复用同一语义色，不恢复旧的小红书红色作为扩展品牌色。
- 保持键盘焦点可见，并支持 `prefers-reduced-motion`。
- 页面内按钮需要服从宿主布局，不应覆盖小红书的核心操作。
- 涉及视觉改动时检查侧边栏常规宽度、375px 窄宽、页面内按钮和 16px 扩展图标。

## 文档与公开发布

- README 中的功能、权限和验证命令必须与当前仓库一致。
- 不写入本机绝对路径、个人信息、Cookie、Token 或内部服务地址。
- 仓库没有某项能力时应直接说明，不虚构测试、CI、构建或发布状态。
- 本项目使用 MIT License。修改公开文件或发布产物时应保留版权声明和许可证文本。
- 修改权限、目录、导出格式或用户流程时，同步更新 `README.md`、本文件和 `CLAUDE.md` 中受影响的内容。

## 验证

根据改动范围选择最相关的检查。基础静态检查：

```bash
node --check background/service-worker.js
node --check content/active-collector.js
node --check content/extractor.js
node --check content/floatball.js
node --check content/inline-buttons.js
node --check sidepanel/sidepanel.js
node --check sidepanel/save-manager.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"
```

还应运行：

- manifest 或权限改动：扫描废弃脚本、域名和消息类型是否残留。
- 采集改动：在对应小红书页面复现并验证开始、进度、停止、完成和错误状态。
- 导出改动：至少验证一种纯文本格式和 ZIP，检查文件名、内容和空数据错误。
- 界面改动：在真实浏览器中检查布局、点击、键盘焦点、窄宽和长中文。
- 删除或重命名文件：运行 `rg` 检查所有引用。

不要把静态语法通过描述为浏览器运行验证。无法进行真实页面验证时，应明确剩余风险。

## 交付

交付说明保持简短，包含：

- 改了什么；
- 实际运行了哪些检查；
- 哪些浏览器或平台行为仍未验证；
- 是否存在许可证、平台接口变化或外部访问限制等未解决问题。
