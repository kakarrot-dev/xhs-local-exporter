/**
 * Active Collector — 主动采集执行器
 * 职责：接收 ACTIVE_COLLECT 消息，按 target 触发对应区域的 DOM 滚动，
 *       让 XHS 自动加载更多数据，由 interceptor → extractor → mid-station 链路被动入中转站
 * 运行环境：Content Script (ISOLATED world)
 * 上游：service-worker.js（转发 ACTIVE_COLLECT / STOP_COLLECT）
 * 下游：chrome.runtime.sendMessage 上报 COLLECT_PROGRESS（service-worker 再转发到 sidepanel）
 *
 * 设计原则：
 *   - 只触发滚动让 XHS 自己加载，不直接 fetch API（避免风控）
 *   - 间隔按 G4 三档（1-20/3s 固定 · 21-50/5-8s 区间随机 · 50+/15-30s 区间随机）
 *   - 博主列表按实际入库数量、页底停滞、超时或手动停止结束
 *   - 同时仅允许一个任务（避免多个并发）
 *   - STOP_COLLECT 立刻终止当前任务
 *   - DOM 找不到目标时静默退出，不报错
 */

(function() {
  'use strict';

  // ==================== 扩展上下文失效保护 ====================

  /** 标记扩展 context 已失效（chrome 重载扩展后旧 content script 不再有效） */
  let isContextInvalid = false;

  /**
   * 判断错误是否为"扩展上下文失效"（chrome 重载扩展后的预期错误）
   * @param {Error|null} e
   * @returns {boolean}
   */
  function isInvalidatedContextError(e) {
    return !!e && typeof e.message === 'string' && e.message.includes('Extension context invalidated');
  }

  // ==================== 常量 ====================

  /**
   * 每次滚动允许加载的笔记/评论估值，用于按用户 count 估算所需滚动次数
   * G5: 不设硬上限，count 越大滚动次数越多；自然到底由 STILLNESS_LIMIT 兜底
   */
  const SCROLL_BUDGET_RATIO = 0.25;

  /** 到达页底后，允许连续等待新内容的轮数。 */
  const STILLNESS_LIMIT = 3;
  const CREATOR_LIST_MIN_TIMEOUT_MS = 5 * 60 * 1000;

  /** G4 档位边界（条数）与对应间隔（毫秒） */
  const TIER_1_MAX = 20;
  const TIER_2_MAX = 50;
  const TIER_1_INTERVAL_MS = 3000;
  const TIER_2_MIN_MS = 5000;
  const TIER_2_MAX_MS = 8000;
  const TIER_3_MIN_MS = 15000;
  const TIER_3_MAX_MS = 30000;

  /** 不需要滚动的 target（已被被动拦截覆盖，直接 done） */
  const NOOP_TARGETS = new Set([
    'note-detail',
    'note-list',
    'note-images',
    'note-text',
    // note-full 改造（2026-05-12）：从 NOOP 移除，走评论容器滚动以一站采集媒体+文案+评论
    'creator-profile',
    'creator-full',
    // page-notes：本轮（2026-05-12）改为"按当前 DOM 可见笔记入库"，不再驱动滚动
    // 用户反馈滚动会引入不在当前页/不符合筛选项的笔记
    'page-notes',
  ]);

  /** 走评论容器滚动的 target（comments 单采评论；note-full 采全部时也需要把评论补齐） */
  const COMMENT_SCROLL_TARGETS = new Set(['comments', 'note-full']);

  /** 评论容器候选选择器（按顺序兜底） */
  const COMMENTS_CONTAINER_SELECTORS = [
    '.comments-container',
    '.note-comments',
    '.note-scroller',
    '[class*="commentList"]',
    '[class*="comments-el"]',
  ];

  /** 滚动幅度兜底值（用于容器/视口高度过小时） */
  const SCROLL_DELTA_FLOOR = 400;

  const NOTE_CARD_LINKS = 'a[href*="/explore/"], a[href*="/search_result/"], a[href*="/user/profile/"]';

  /** 从卡片链接读取笔记 ID；博主页链接必须属于当前博主。 */
  function noteIdFromCardLink(anchor) {
    try {
      const href = anchor.getAttribute('href') || '';
      const path = new URL(href, location.href).pathname;
      const feed = path.match(/^\/(?:explore|search_result)\/([0-9a-z]{16,32})\/?$/i);
      if (feed) return feed[1];
      const profile = path.match(/^\/user\/profile\/([^/]+)\/([0-9a-z]{16,32})\/?$/i);
      const currentProfile = new URL(location.href).pathname.match(/^\/user\/profile\/([^/]+)/i);
      return profile && currentProfile && profile[1] === currentProfile[1] ? profile[2] : null;
    } catch (e) {
      return null;
    }
  }

  /** 详情阶段：modal 关闭后等待动画消失的固定延时（毫秒） */
  const DETAIL_MODAL_CLOSE_WAIT_MS = 400;
  const DETAIL_MODAL_CLOSE_MAX_ATTEMPTS = 10;

  /** 详情阶段：点击卡片到详情 API 返回的最低等待（毫秒，与 G4 取较大值） */
  const DETAIL_MIN_WAIT_MS = 2000;

  /** 详情阶段：单笔记之间的独立间隔（毫秒，区间随机）—— 避免触发小红书风控 */
  const DETAIL_PHASE_MIN_MS = 10000;
  const DETAIL_PHASE_MAX_MS = 25000;

  /** 风控页特征文本（DOM body 含任一即认为已被风控） */
  const RISK_CONTROL_TEXT_PATTERN = /当前笔记暂时无法浏览|请打开小红书\s*App\s*扫码|可疑访问|账号异常/i;

  /**
   * XHS 搜索/发现页排序筛选：UI 文案 → 标准化 sortBy 字段
   * 默认 general（综合）；未识别时返回 'general'
   */
  const SORT_LABEL_TO_KEY = {
    '综合': 'general',
    '最新': 'latest',
    '最多点赞': 'most_liked',
    '最多评论': 'most_commented',
    '最多收藏': 'most_collected',
  };

  /**
   * 从 URL 查询参数推断当前排序，命中常见 XHS 参数名（sort / sort_type / orderBy）+ 多种取值
   * @returns {string|null} 命中返回标准化 sortBy；否则 null
   */
  function detectSortByFromUrl() {
    try {
      const u = new URL(location.href);
      const raw = (u.searchParams.get('sort')
        || u.searchParams.get('sort_type')
        || u.searchParams.get('sortType')
        || u.searchParams.get('orderBy')
        || '').toLowerCase();
      if (!raw) return null;
      if (/time|latest|new|recent/.test(raw)) return 'latest';
      if (/comment/.test(raw)) return 'most_commented';
      if (/collect|favorite|star/.test(raw)) return 'most_collected';
      if (/popular|liked|like|hot/.test(raw)) return 'most_liked';
      if (/general|all|default/.test(raw)) return 'general';
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 从 DOM 收集瀑布流可见笔记的 ID + 当前展示的互动数字（按 DOM 顺序）
   * - noteId：用于 SW 按白名单过滤入库
   * - displayValue：用户在 XHS 卡片上看到的那个数字（如 "2845" / "1.3万"）；
   *   SW 据此和 API 的 liked/commented/collected_count 做值比对，反推当前 sortBy
   * 用法：empty-page / search-page 触发 page-notes 时，让中转站展示与小红书 UI 完全一致
   * @param {number} limit - 最多取前 N 个；0/未传不限制
   * @returns {Array<{noteId: string, displayValue: string}>} 卡片描述数组（DOM 顺序）
   */
  function collectFeedNoteCards(limit, profilePath = null) {
    const seen = new Set();
    const out = [];
    try {
      const anchors = document.querySelectorAll(NOTE_CARD_LINKS);
      for (const a of anchors) {
        const nid = noteIdFromCardLink(a);
        if (!nid) continue;
        // 切换搜索分类或筛选后，宿主可能保留已隐藏的旧卡片；只采当前渲染的结果。
        if (!a.getClientRects().length || getComputedStyle(a).visibility !== 'visible') continue;
        if (seen.has(nid)) continue;
        const card = a.closest('[class*="note-item"], [class*="note-card"], section[data-index]') || a.parentElement;
        if (profilePath) {
          const path = new URL(a.getAttribute('href'), location.href).pathname;
          const author = card?.querySelector?.('.author-wrapper a[href*="/user/profile/"]');
          const authorPath = author ? new URL(author.getAttribute('href'), location.href).pathname.replace(/\/$/, '') : null;
          if (authorPath ? authorPath !== profilePath : !path.startsWith(`${profilePath}/`)) continue;
        }
        seen.add(nid);
        const displayValue = card ? extractCardDisplayValue(card) : '';
        const summary = { noteId: nid, displayValue };
        if (card && typeof card.querySelector === 'function' && /^\/user\/profile\/[^/]+\/?$/i.test(new URL(location.href).pathname)) {
          const getText = selector => (card.querySelector(selector)?.textContent || '').trim();
          const displayTitle = getText('.footer .title');
          const likedCount = getText('.like-wrapper .count');
          const authorNickname = getText('.author-wrapper .author .name');
          if (displayTitle) summary.displayTitle = displayTitle;
          if (likedCount) summary.likedCount = likedCount;
          if (authorNickname) summary.authorNickname = authorNickname;
          summary.source = 'creator-card';
        }
        out.push(summary);
        if (limit && out.length >= limit) break;
      }
    } catch (e) {
      console.warn('[XHS Helper Collector] collectFeedNoteCards 异常:', e.message);
    }
    return out;
  }

  /**
   * 旧接口：仅返回 noteId 数组（保留以兼容已注入的旧 inline-buttons / floatball）
   * @param {number} limit
   * @returns {string[]}
   */
  function collectFeedNoteIds(limit) {
    return collectFeedNoteCards(limit).map(c => c.noteId);
  }

  /** 用户搜索结果仅包含卡片摘要，不代表博主主页的完整资料。 */
  function collectSearchCreators(limit = 0) {
    const active = document.querySelector('.content-container .channel.active');
    if (!active || active.textContent.trim() !== '用户') return [];
    const seen = new Set();
    const results = [];
    for (const card of document.querySelectorAll('.user-list-item')) {
      if (!card.getClientRects().length || getComputedStyle(card).visibility !== 'visible') continue;
      const anchor = card.querySelector('a[href*="/user/profile/"]');
      if (!anchor) continue;
      let id;
      try { id = new URL(anchor.getAttribute('href'), location.href).pathname.match(/^\/user\/profile\/([\da-z]+)\/?$/i)?.[1]; }
      catch (e) { continue; }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const getText = selector => (card.querySelector(selector)?.textContent || '').trim();
      const item = { userId: id, source: 'search-user-card' };
      const nickname = getText('.user-name');
      const redId = getText('.user-desc').replace(/^小红书号\s*[:：]\s*/, '').trim();
      const details = Array.from(card.querySelectorAll('.user-desc-box'), el => el.textContent || '').join(' ');
      const fans = details.match(/粉丝\s*[·・:：]?\s*([\d.,]+\s*(?:万|千|w|k)?)/i)?.[1]?.trim();
      const notes = details.match(/笔记\s*[·・:：]?\s*([\d.,]+\s*(?:万|千|w|k)?)/i)?.[1]?.trim();
      if (nickname) item.nickname = nickname;
      if (redId) item.redId = redId;
      if (fans) item.fansCount = fans;
      if (notes) item.noteCount = notes;
      results.push(item);
      if (limit && results.length >= limit) break;
    }
    return results;
  }

  /**
   * 从 feed 卡片节点中提取"页面上展示的那个互动数字"
   * 卡片同一时间只展示一项数字（小红书 UI 按当前 sort 切换），找到的第一个数字即用户看到的那个
   * @param {HTMLElement} card - 笔记卡片根节点
   * @returns {string} 例如 "2845" / "1.3万" / 空串（卡片暂未渲染数字）
   */
  function extractCardDisplayValue(card) {
    try {
      // 候选元素：常见为 span/button/div 内的纯数字文本
      const leaves = card.querySelectorAll('span, button, div, p');
      for (const leaf of leaves) {
        if (leaf.children.length > 0) continue;
        const t = (leaf.textContent || '').trim();
        if (!t) continue;
        // 形如 503 / 1.3万 / 9525 / 2.4k
        if (/^[\d][\d.,]*(?:\s*(?:万|千|w|k))?$/i.test(t)) {
          return t;
        }
      }
    } catch (e) { /* DOM 异常忽略，返回空串 */ }
    return '';
  }

  /**
   * 从可见卡片的互动图标推断当前排序——筛选下拉关闭时，卡片上展示的唯一一项统计反向给出排序维度
   * 在卡片节点内找含 like/heart/comment/collect 关键字的 class / svg href，命中即对应映射
   * @returns {string|null} 命中返回标准化 sortBy；否则 null
   */
  function detectSortByFromCardIcon() {
    try {
      const cardSelectors = [
        '.feeds-page .note-item',
        '.feeds-container .note-item',
        '.search-result-container .note-item',
        '[class*="note-item"]',
        '[class*="note-card"]',
        'section[data-index]',
      ];
      let card = null;
      for (const sel of cardSelectors) {
        try {
          const el = document.querySelector(sel);
          if (el) { card = el; break; }
        } catch (e) { /* selector 无效跳过 */ }
      }
      if (!card) return null;
      // 把 class / svg href / use 属性铺平为小写字符串，做关键字命中
      const fingerprint = (
        card.outerHTML
        || ''
      ).toLowerCase();
      // 顺序：评论/收藏 优先，避免被 "like-button" 等通用样式抢先
      if (/(comment-count|comment-fill|#comment|chat-fill)/.test(fingerprint)) return 'most_commented';
      if (/(collect-count|collect-fill|#collect|star-fill|#star)/.test(fingerprint)) return 'most_collected';
      if (/(like-count|like-fill|#like|heart-fill|#heart|liked-icon)/.test(fingerprint)) return 'most_liked';
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 从筛选下拉中已选中的项推断（仅在下拉被用户打开时有效）
   * @returns {string|null} 命中返回标准化 sortBy；否则 null
   */
  function detectSortByFromOpenDropdown() {
    try {
      const activeCandidates = document.querySelectorAll(
        '.sort-arrow-container .active, .filter-options .active, [class*="sort"] .active, .filters .active, [class*="filter"] [class*="active"]',
      );
      for (const el of activeCandidates) {
        const text = (el.textContent || '').trim();
        if (SORT_LABEL_TO_KEY[text]) return SORT_LABEL_TO_KEY[text];
      }
      const allCandidates = document.querySelectorAll('div, span, li, a, button');
      for (const el of allCandidates) {
        if (el.children.length > 0) continue;
        const text = (el.textContent || '').trim();
        if (!SORT_LABEL_TO_KEY[text]) continue;
        try {
          const style = getComputedStyle(el);
          const color = style.color || '';
          if (/rgb\(\s*255\s*,\s*(2[0-9]|3[0-9]|4[0-9])\s*,\s*(5[0-9]|6[0-9]|7[0-9])\s*\)/.test(color)) {
            return SORT_LABEL_TO_KEY[text];
          }
        } catch (e) { /* 异常忽略 */ }
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 当前搜索/发现页激活的排序项（统一入口）
   * 多探测器组合：URL 参数 → 已打开的筛选下拉 → 可见卡片图标，任一命中即返回
   * 都没命中时回落 'general'（综合）—— 与 XHS 默认 UI 一致
   * @returns {string} 标准化 sortBy 值
   */
  function detectSortBy() {
    return detectSortByFromUrl()
      || detectSortByFromOpenDropdown()
      || detectSortByFromCardIcon()
      || 'general';
  }

  // ==================== 当前任务状态 ====================

  /**
   * 当前任务（同时仅一个）
   * @type {null | { target: string, count: number, scrolled: number, stopped: boolean }}
   */
  let currentTask = null;

  // ==================== 工具函数 ====================

  /**
   * 按 G4 三档计算单次滚动后的等待间隔（毫秒），同档内区间随机
   * @param {number} totalCount - 用户期望的总采集量
   * @returns {number} 毫秒
   */
  function computeIntervalMs(totalCount) {
    if (totalCount <= TIER_1_MAX) return TIER_1_INTERVAL_MS;
    if (totalCount <= TIER_2_MAX) {
      return TIER_2_MIN_MS + Math.floor(Math.random() * (TIER_2_MAX_MS - TIER_2_MIN_MS));
    }
    return TIER_3_MIN_MS + Math.floor(Math.random() * (TIER_3_MAX_MS - TIER_3_MIN_MS));
  }

  /**
   * 沿 DOM 向上找最近的"可滚动祖先"（overflow-y 是 auto/scroll 且实际有溢出）
   * @param {Element|null} el - 起点
   * @returns {Element|null}
   */
  function findScrollableAncestor(el) {
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      try {
        const style = getComputedStyle(cur);
        const oy = style.overflowY;
        if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight + 10) {
          return cur;
        }
      } catch (e) { /* 跨域 iframe 拿不到 style 等异常忽略 */ }
      cur = cur.parentElement;
    }
    return null;
  }

  /**
   * 找到目标 DOM 滚动容器
   * 评论场景需要找独立滚动容器；其他 target 直接用 window 滚动
   * 评论容器找不到时返回 null，由 startCollect 报错退出（不 fallback 到 window 滚动，
   * 因为整页滚动既不会触发评论加载，又会干扰用户阅读笔记 · 2026-05-12 修复 #window-scroll）
   * @param {string} target - 采集目标
   * @returns {Element|null} null 表示用 window 滚动（仅非 comments target）；comments target null 表示找不到容器
   */
  function findScrollTarget(target) {
    if (!COMMENT_SCROLL_TARGETS.has(target)) return null;
    // 第一轮：预设选择器命中即返回（不再要求 scrollHeight > clientHeight，
    // 评论少时容器不需要滚动也算找到 —— 由 startCollect 的快速路径处理"无需滚动"场景）
    for (const sel of COMMENTS_CONTAINER_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch (e) {
        // selector 无效就跳过下一个
      }
    }
    // 第二轮：基于"共 N 条评论" / "评论 N" 文本元素往上找可滚动祖先
    // 小红书 DOM 类名经常变，但评论区标题文本是稳定特征
    try {
      const textNodes = document.querySelectorAll('div, span, h3, h4, p');
      for (const el of textNodes) {
        if (el.children.length > 1) continue;
        const t = (el.textContent || '').trim();
        if (/^共\s*[\d,]+\s*条评论$/.test(t) || /^评论\s*\(?\s*[\d,]+\s*\)?$/.test(t)) {
          const sc = findScrollableAncestor(el);
          if (sc) return sc;
          // 没有可滚动祖先 —— 评论已全在初始视口，把文本元素的父容器作为 anchor
          // 后续 startCollect 快速路径会识别"无需滚动"直接 done
          if (el.parentElement) return el.parentElement;
        }
      }
    } catch (e) { /* 文本兜底失败就当找不到 */ }
    return null;
  }

  /**
   * 触发一次滚动
   * @param {Element|null} container - 容器，null 表示 window
   */
  function performScroll(container) {
    try {
      if (container) {
        const delta = Math.max(SCROLL_DELTA_FLOOR, container.clientHeight - 100);
        container.scrollBy({ top: delta, behavior: 'smooth' });
      } else {
        const delta = Math.max(SCROLL_DELTA_FLOOR, window.innerHeight - 100);
        window.scrollBy({ top: delta, behavior: 'smooth' });
      }
    } catch (e) {
      console.warn('[XHS Helper Collector] 滚动失败:', e.message);
    }
  }

  /**
   * 按用户 count 估算评论滚动或查找详情卡片的次数。
   * @param {number} count - 用户期望的总数量
   * @returns {number}
   */
  function computeMaxAttempts(count) {
    return Math.max(3, Math.ceil(count * SCROLL_BUDGET_RATIO) + 3);
  }

  /**
   * 读取当前滚动容器（或文档）的总高度，用于到底检测
   * @param {Element|null} container - 滚动容器，null 表示文档
   * @returns {number}
   */
  function readScrollHeight(container) {
    if (container) return container.scrollHeight;
    return document.documentElement.scrollHeight || document.body.scrollHeight || 0;
  }

  /** 高页面高度不变并不表示已到底，还须确认滚动位置。 */
  function isAtScrollBottom(container, height) {
    const top = container ? container.scrollTop : window.scrollY;
    const viewport = container ? container.clientHeight : window.innerHeight;
    if (!Number.isFinite(top) || !Number.isFinite(viewport) || !height) return true;
    return top + viewport >= height - 10;
  }

  /**
   * 上报进度给 service-worker，由 SW 再转发给 sidepanel
   * @param {'start'|'scroll'|'done'|'stopped'|'error'} stage - 阶段
   * @param {Object} payload - 附加数据
   */
  function notifyProgress(stage, payload) {
    if (isContextInvalid) return;
    try {
      chrome.runtime.sendMessage(
        { type: 'COLLECT_PROGRESS', stage, creatorSessionId: currentTask?.creatorSessionId, ...payload },
        () => { void chrome.runtime.lastError; }
      );
    } catch (e) {
      if (isInvalidatedContextError(e)) {
        isContextInvalid = true;
        return;
      }
      console.warn('[XHS Helper Collector] 上报进度失败:', e.message);
    }
  }

  /**
   * Promise 延时
   * @param {number} ms - 毫秒
   * @returns {Promise<void>}
   */
  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** 补收刚渲染的博主卡片，并以本次实际入库的笔记作为进度。 */
  function syncCreatorNoteCards(task, profilePath, finishList = false) {
    if (new URL(location.href).pathname.replace(/\/$/, '') !== profilePath || isRiskControlActive()) {
      return Promise.reject(new Error('博主主页已离开或出现访问限制，采集已结束'));
    }
    return new Promise((resolve, reject) => {
      try {
        const cards = collectFeedNoteCards(0, profilePath);
        chrome.runtime.sendMessage({
          type: 'SYNC_CREATOR_NOTE_CARDS',
          creatorSessionId: task.creatorSessionId,
          cards,
          finishList,
        }, response => {
          const error = chrome.runtime.lastError;
          if (isInvalidatedContextError(error)) isContextInvalid = true;
          if (error || !response?.ok || !Array.isArray(response.noteIds)) {
            reject(new Error(response?.error || '无法确认本次博主笔记，请刷新后重试'));
            return;
          }
          resolve(response.noteIds);
        });
      } catch (e) {
        if (isInvalidatedContextError(e)) isContextInvalid = true;
        reject(e);
      }
    });
  }

  // ==================== 主流程 ====================

  /**
   * 启动一次采集任务
   * @param {string} target - 采集目标（'page-notes' | 'comments' | 'creator-notes' 等）
   * @param {Object} options - { count, filterReply, ... }
   */
  async function startCollect(target, options) {
    // NOOP target（如 note-detail / creator-profile）已经被被动拦截覆盖，直接完成
    if (NOOP_TARGETS.has(target)) {
      notifyProgress('done', { target, scrolled: 0, reason: 'no-scroll-needed' });
      return;
    }

    // 已有任务时自动接管：停掉旧的，启动新的（避免用户看到"已有任务进行中"困惑）
    if (currentTask) {
      currentTask.stopped = true;
      console.log('[XHS Helper Collector] 旧任务被新任务接管');
    }

    const count = parseTargetCount(options?.count, target);
    const maxAttempts = computeMaxAttempts(count);
    const task = { target, count, scrolled: 0, stopped: false, failed: false, creatorSessionId: options?.creatorSessionId };
    currentTask = task;

    const scrollEl = findScrollTarget(target);
    // 评论容器滚动 target（comments / note-full）必须先找到评论容器才滚动 —— window 滚动
    // 既不会触发评论加载，又会让用户看到整个笔记页面被自动滚走，UX 很糟。找不到就直接报错退出。
    if (COMMENT_SCROLL_TARGETS.has(target) && !scrollEl) {
      notifyProgress('error', { target, message: '未找到评论容器，请滚动到评论区后重试' });
      currentTask = null;
      return;
    }

    // 快速完成路径：容器不需要滚动（评论已全部在初始视口加载完）→ 直接 done
    // 由 startCollectSession 的 snapshotExistingDataToMidStation 把已拦截到的评论入站
    if (
      COMMENT_SCROLL_TARGETS.has(target)
      && scrollEl
      && scrollEl.scrollHeight <= scrollEl.clientHeight + 10
    ) {
      notifyProgress('start', { target, count, maxAttempts: 0 });
      notifyProgress('done', { target, scrolled: 0, reason: 'all-loaded' });
      currentTask = null;
      return;
    }

    const creatorNotes = target === 'creator-notes';
    // 为长列表保留足够的滚动时间，小目标也要能滚过高首屏。
    const listDeadline = creatorNotes ? Date.now() + Math.max(
      CREATOR_LIST_MIN_TIMEOUT_MS,
      maxAttempts * (count <= TIER_2_MAX ? TIER_2_MAX_MS : TIER_3_MAX_MS),
    ) : 0;
    let reason;
    notifyProgress('start', { target, count, maxAttempts: creatorNotes ? 0 : maxAttempts });

    try {
      const profilePath = creatorNotes ? new URL(location.href).pathname.replace(/\/$/, '') : null;
      let noteIds = creatorNotes ? await syncCreatorNoteCards(task, profilePath) : [];
      let lastHeight = readScrollHeight(scrollEl);
      let stillCount = 0;
      while (creatorNotes ? noteIds.length < count : task.scrolled < maxAttempts) {
        if (currentTask !== task || task.stopped) break;
        if (creatorNotes && Date.now() >= listDeadline) {
          reason = 'list-timeout';
          break;
        }
        if (creatorNotes && (new URL(location.href).pathname.replace(/\/$/, '') !== profilePath || isRiskControlActive())) {
          throw new Error('博主主页已离开或出现访问限制，采集已结束');
        }
        const lastCount = noteIds.length;
        performScroll(scrollEl);
        task.scrolled++;
        const delay = computeIntervalMs(count);
        notifyProgress('scroll', { target, scrolled: task.scrolled, nextDelayMs: delay });
        await sleep(delay);
        if (currentTask !== task || task.stopped) break;
        if (creatorNotes) noteIds = await syncCreatorNoteCards(task, profilePath);
        if (currentTask !== task || task.stopped) break;
        // 虚拟列表可能保持相同高度，仍可继续接纳新笔记。
        const h = readScrollHeight(scrollEl);
        if (noteIds.length === lastCount && h === lastHeight && isAtScrollBottom(scrollEl, h)) {
          stillCount++;
          if (stillCount >= STILLNESS_LIMIT) {
            reason = 'list-stalled';
            break;
          }
        } else {
          stillCount = 0;
          lastHeight = h;
        }
      }

      if (creatorNotes && options?.withDetail && currentTask === task && !task.stopped) {
        noteIds = await syncCreatorNoteCards(task, profilePath, true);
        if (currentTask === task && !task.stopped) await runDetailPhase(task, noteIds.slice(0, count));
      }
    } catch (e) {
      if (currentTask === task && !task.stopped && !isContextInvalid) {
        task.failed = true;
        notifyProgress('error', { target, message: e.message });
        console.warn('[XHS Helper Collector] 任务异常:', e.message);
      }
    }

    // 只有"我仍是 currentTask"时才广播终态 + 清空（被取代时由新任务负责）
    if (currentTask === task) {
      if (!task.failed && !isContextInvalid) {
        const finalStage = task.stopped ? 'stopped' : 'done';
        notifyProgress(finalStage, { target, scrolled: task.scrolled, reason });
      }
      currentTask = null;
    }
  }

  /**
   * 通过 noteId 在 DOM 中找到对应的笔记卡片锚点
   * @param {string} noteId
   * @returns {HTMLElement|null}
   */
  function findNoteCardByNoteId(noteId) {
    try {
      for (const anchor of document.querySelectorAll(NOTE_CARD_LINKS)) {
        if (noteIdFromCardLink(anchor) !== noteId) continue;
        // 同一卡片可能有 display:none 的占位链接，点击它不会打开详情。
        if (anchor.getClientRects().length === 0 || getComputedStyle(anchor).visibility !== 'visible') continue;
        return anchor;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 关闭当前打开的笔记详情 modal：优先 ESC 键，兜底找 .close 类按钮
   */
  function closeNoteDetailModal() {
    try {
      const ev = new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
      });
      document.dispatchEvent(ev);
    } catch (e) { /* ESC 失败兜底找按钮 */ }
    // 兜底：找 modal 右上的关闭按钮（小红书常见类名 .close, .close-circle, .close-mask）
    try {
      const closeBtn = document.querySelector('.note-detail .close, .close-circle, .note-container .close, [class*="close-btn"]');
      if (closeBtn instanceof HTMLElement) closeBtn.click();
    } catch (e) { /* DOM 类名找不到就放弃，下一轮点击新卡时 modal 会被新内容替换 */ }
  }

  /**
   * 详情阶段：按 noteIds 顺序逐个打开笔记 modal，等待详情 API 自动拦截
   * 关键设计：
   *   - 找不到卡片就跳过该条（DOM 类名变动兜底，由用户决定）
   *   - 每条之间按 G4 间隔等待，给 interceptor 留拦截时间
   *   - currentTask.stopped 立刻中断
   * @param {Object} task - 当前任务对象
   * @param {string[]} noteIds - 会话中实际接收的笔记
   */
  async function runDetailPhase(task, noteIds) {
    const count = task.count;
    const profilePath = new URL(location.href).pathname;
    if (noteIds.length === 0) {
      notifyProgress('detail-start', { target: task.target, detailScrolled: 0, detailTotal: 0 });
      return;
    }
    // 长列表可能替换屏外卡片；从顶部开始按原列表顺序寻找各笔记。
    if (Number.isFinite(window.scrollY) && window.scrollY > 0 && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      await sleep(computeIntervalMs(count));
    }
    notifyProgress('detail-start', { target: task.target, detailScrolled: 0, detailTotal: noteIds.length });

    for (let i = 0; i < noteIds.length; i++) {
      if (currentTask !== task || task.stopped) break;
      const nid = noteIds[i];
      let card = findNoteCardByNoteId(nid);
      // 若卡片尚未渲染，沿页面正常滚动并等待宿主加载，保留原有频率与停止边界。
      for (let attempt = 0; !card && attempt < computeMaxAttempts(count); attempt++) {
        if (currentTask !== task || task.stopped) break;
        const before = window.scrollY;
        performScroll(null);
        const delay = computeIntervalMs(count);
        notifyProgress('scroll', { target: task.target, scrolled: task.scrolled, nextDelayMs: delay });
        await sleep(delay);
        card = findNoteCardByNoteId(nid);
        if (!card && window.scrollY === before && isAtScrollBottom(null, readScrollHeight(null))) break;
      }
      if (currentTask !== task || task.stopped) break;
      if (!card) {
        notifyProgress('detail-skip', {
          target: task.target,
          detailScrolled: i + 1,
          detailTotal: noteIds.length,
          noteId: nid,
          reason: 'card-not-found',
        });
        continue;
      }
      try {
        card.click();
      } catch (e) {
        console.warn('[XHS Helper Collector] 详情点击失败:', e.message);
        notifyProgress('detail-skip', {
          target: task.target,
          detailScrolled: i + 1,
          detailTotal: noteIds.length,
          noteId: nid,
          reason: 'click-failed',
        });
        continue;
      }
      notifyProgress('detail-progress', {
        target: task.target,
        detailScrolled: i + 1,
        detailTotal: noteIds.length,
        noteId: nid,
      });
      // 等 modal 打开 + 详情 API 返回 + interceptor 拦截
      // 用独立的详情阶段间隔（10-25s 随机），避免触发风控
      const waitMs = Math.max(DETAIL_MIN_WAIT_MS, computeDetailPhaseIntervalMs());
      await sleep(waitMs);
      if (currentTask !== task || task.stopped) break;
      // 风控检测：modal 打开后页面出现"无法浏览/扫码"提示就立即停止本轮采集
      if (isRiskControlActive()) {
        task.failed = true;
        notifyProgress('error', {
          target: task.target,
          message: '已触发小红书风控，请稍后重试（建议减少数量或登录小红书 App 解锁）',
          detailScrolled: i + 1,
          detailTotal: noteIds.length,
        });
        closeNoteDetailModal();
        task.stopped = true;
        break;
      }
      closeNoteDetailModal();
      // 宿主关闭弹窗后会异步回到博主页；路由尚未返回时无法定位下一张主页卡片。
      for (let attempt = 0; attempt < DETAIL_MODAL_CLOSE_MAX_ATTEMPTS; attempt++) {
        await sleep(DETAIL_MODAL_CLOSE_WAIT_MS);
        if (currentTask !== task || task.stopped || new URL(location.href).pathname === profilePath) break;
      }
      if (currentTask === task && !task.stopped && new URL(location.href).pathname !== profilePath) {
        throw new Error('笔记详情关闭后未能返回博主主页，请手动关闭后重试');
      }
    }
  }

  /**
   * 详情阶段单笔记之间的间隔（毫秒，10-25s 区间随机）
   * 与 computeIntervalMs（滚动间隔，3-30s 按数量分档）独立 —— 详情阶段更慢更随机以避风控
   * @returns {number}
   */
  function computeDetailPhaseIntervalMs() {
    return DETAIL_PHASE_MIN_MS + Math.floor(Math.random() * (DETAIL_PHASE_MAX_MS - DETAIL_PHASE_MIN_MS));
  }

  /**
   * 检测页面是否处于"风控限制"状态
   * 命中 RISK_CONTROL_TEXT_PATTERN 即认为已被风控（出现二维码扫码页等）
   * @returns {boolean}
   */
  function isRiskControlActive() {
    try {
      const t = document.body?.innerText ?? document.body?.textContent ?? '';
      return RISK_CONTROL_TEXT_PATTERN.test(t);
    } catch (e) {
      return false;
    }
  }

  /**
   * 解析用户传入的 count，应用类型默认值
   * @param {any} raw - options.count 原值
   * @param {string} target - 用于决定默认值
   * @returns {number} 1-9999 范围内的正整数
   */
  function parseTargetCount(raw, target) {
    // note-full 与 comments 共享评论数量默认值（"采全部"走评论容器滚动同一档位）
    const defaults = { comments: 50, 'note-full': 50, 'creator-notes': 20, 'page-notes': 20 };
    const fallback = defaults[target] || 20;
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    // G5: 不设上限，9999 仅作为防御性兜底（避免 NaN/Infinity 进入循环估算）
    return Math.min(parsed, 9999);
  }

  /**
   * 停止当前任务（不删除任务，等循环到下一轮自然退出）
   */
  function stopCollect() {
    if (currentTask) {
      currentTask.stopped = true;
    }
  }

  // ==================== 消息监听 ====================

  /**
   * 接收来自 service-worker 转发的 ACTIVE_COLLECT / STOP_COLLECT
   * 以及来自 sidepanel 经 SW tabs.sendMessage 转发的 GET_PAGE_SORT 探测请求
   */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ACTIVE_COLLECT') {
      startCollect(msg.target, msg.options || {});
    } else if (msg.type === 'STOP_COLLECT') {
      stopCollect();
    } else if (msg.type === 'GET_SEARCH_KEYWORD') {
      const input = document.querySelector(
        '#search-input, #search-input-in-feeds, textarea[placeholder*="搜索"], input[type="search"], input[placeholder*="搜索"], header input[type="text"], .search-bar input',
      );
      sendResponse({ keyword: input?.value?.trim() || '' });
      return true;
    } else if (msg.type === 'GET_PAGE_SORT') {
      // 一次性返回采集所需的页面元数据：当前排序 + DOM 可见卡片（含展示数字）
      // SW 用 displayValue 反推 sortBy（值比对法），并用 noteId 列表做白名单
      const cards = collectFeedNoteCards(0);
      sendResponse({
        sortBy: detectSortBy(),
        visibleNoteIds: cards.map(c => c.noteId),
        visibleNoteCards: cards,
      });
      return true;
    }
  });

  // 同一 ISOLATED world 内，让 inline-buttons.js / floatball.js 直接读结果，避免重复实现
  try {
    window.__xhsHelperDetectSortBy = detectSortBy;
    window.__xhsHelperCollectSearchCreators = collectSearchCreators;
    window.__xhsHelperCollectFeedNoteIds = collectFeedNoteIds;
    window.__xhsHelperCollectFeedNoteCards = collectFeedNoteCards;
  } catch (e) { /* iframe / sandbox 环境忽略 */ }

  console.log('[XHS Helper Collector] active-collector.js ready');
})();
