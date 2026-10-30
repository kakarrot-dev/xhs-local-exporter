/**
 * XHS Data Extractor — 数据解析转发器
 * 职责：接收 interceptor 拦截到的 API 数据，通过 Processor 解析后转发给 service-worker
 *       不维护本地数据缓存（数据统一由 DataManager 管理）
 * 运行环境：Content Script (ISOLATED world)
 * 上游：interceptor.js (通过 window.postMessage 接收拦截数据)
 * 下游：service-worker.js (通过 chrome.runtime.sendMessage 转发解析后的数据)
 *
 * 架构：采用工厂 + 策略模式处理不同 API 类型的数据
 *   - DataProcessor（base.js）：策略接口基类
 *   - ProcessorFactory（factory.js）：根据 apiType 分发到对应 Processor
 *   - 各 Processor（processors/*.js）：只负责 parse()，不做本地存储
 */

(function() {
  'use strict';

  // ========== 扩展上下文失效处理 ==========

  /**
   * 标记扩展 context 已失效（扩展被重新加载后旧 content script 失去 chrome.* 权限）
   * 检测到后断开 observer + 静默退出，不再 warn 污染错误页
   */
  let isContextInvalid = false;

  /**
   * 判断错误是否为"扩展上下文失效"（chrome 重载扩展后的预期错误）
   * @param {Error|null} e - 异常对象
   * @returns {boolean}
   */
  function isInvalidatedContextError(e) {
    return !!e && typeof e.message === 'string' && e.message.includes('Extension context invalidated');
  }

  // ========== 初始化处理器工厂 ==========

  /** @type {ProcessorFactory} */
  const processorFactory = new ProcessorFactory();
  processorFactory.register(new SearchSuggestProcessor(), ['searchSug']);
  processorFactory.register(new NoteListProcessor());
  processorFactory.register(new UserProfileProcessor());
  processorFactory.register(new UserNotesProcessor());
  processorFactory.register(new NoteDetailProcessor());
  processorFactory.register(new CommentsProcessor());
  // 楼中楼采集已停用（需求 2026-05-12：仅采一级评论）—— SubCommentsProcessor 类保留以备日后恢复
  // processorFactory.register(new SubCommentsProcessor());

  // ========== 消息监听：接收 interceptor 拦截的 API 数据 ==========

  /**
   * 监听从 interceptor.js（MAIN world）通过 postMessage 发来的 API 拦截数据
   * 通过 ProcessorFactory 查找对应的 Processor 进行解析，然后转发给 service-worker
   * 不在本地存储数据（数据统一由 DataManager 管理）
   */
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.source !== 'xhs-interceptor') return;
    if (event.data?.type !== 'API_INTERCEPTED') return;

    const { apiType, url, data } = event.data.payload;
    const processor = processorFactory.get(apiType);
    if (!processor) return;

    let parsed;
    try {
      parsed = processor.parse(data, url);
    } catch (e) {
      console.warn(`[XHS Helper] Processor ${apiType} 解析失败:`, e);
      return;
    }

    // 转发给 service-worker → DataManager 统一存储
    if (parsed) {
      if (isContextInvalid) return;
      try {
        chrome.runtime.sendMessage({
          type: 'XHS_DATA',
          apiType,
          data: parsed,
          apiUrl: url,
          pageUrl: window.location.href,
          timestamp: Date.now()
        }, () => { void chrome.runtime.lastError; });
      } catch (e) {
        if (isInvalidatedContextError(e)) {
          isContextInvalid = true;
          return;
        }
        console.warn('[XHS Helper] 转发数据到 service-worker 失败:', e.message);
      }
    }
  });

  // 已注册接收端：请 MAIN world 补发可能在本脚本加载前捕获的首屏数据。
  window.postMessage({ source: 'xhs-extractor', type: 'EXTRACTOR_READY' }, window.location.origin);

  // ========== SPA 路由变化监听 ==========

  /** 上一次记录的页面 URL */
  let lastUrl = window.location.href;

  /**
   * 监听 SPA 路由切换，通知 service-worker 进行数据清理
   * 数据清理由 DataManager 负责，extractor 只发通知
   */
  const urlObserver = new MutationObserver(() => {
    if (isContextInvalid) {
      urlObserver.disconnect();
      return;
    }
    const newUrl = window.location.href;
    if (newUrl !== lastUrl) {
      const wasDetail = isNoteDetailPage(lastUrl);
      const isDetail = isNoteDetailPage(newUrl);
      const isSearch = newUrl.includes('/search_result');

      // 通知 service-worker 执行对应的数据清理
      const clearActiveNoteId = wasDetail && !isDetail;
      const clearNoteList = lastUrl.includes('/search_result') && !isSearch && !isDetail;

      lastUrl = newUrl;

      try {
        chrome.runtime.sendMessage({
          type: 'URL_CHANGED',
          clearActiveNoteId,
          clearNoteList,
          pageUrl: newUrl,
        }, () => { void chrome.runtime.lastError; });
      } catch (e) {
        if (isInvalidatedContextError(e)) {
          isContextInvalid = true;
          urlObserver.disconnect();
          return;
        }
        console.warn('[XHS Helper] 通知 URL 变化失败:', e.message);
      }
    }
  });
  urlObserver.observe(document.documentElement, { childList: true, subtree: true });
})();
