/**
 * XHS Helper Inline Buttons（中转站重构 · 2026-05-11）
 * 职责：在小红书原生 UI 关键位置注入「采集」按钮（评审稿 §10 D13-B）
 * 运行环境：Content Script (ISOLATED world)
 * 上游：background/service-worker.js 推送 PAGE_TYPE_CHANGED / MID_STATION_UPDATE
 * 下游：chrome.runtime.sendMessage({ type: 'ACTIVE_COLLECT', target })
 *
 * 注入位置（评审稿 §10）：
 *   1. 帖子详情页 · 评论区标题旁 → 采集评论 (target: comments)
 *   2. 个人主页 · 头像 / 昵称旁 → 采集资料 (target: creator-profile)
 *   3. 搜索页 · feed 顶部工具栏 → 采集下拉词 (target: keyword)
 *   4. 发现 / 搜索 feed 顶部 → 采集本页笔记 (target: page-notes)
 *
 * 容错（spec §7 + 评审稿 §13）：
 *   - 任一锚点找不到 → 静默退出（console.warn 但不抛错）
 *   - 小红书 DOM 改版 → 不影响悬浮球与侧边栏
 *
 * 性能约束（CLAUDE.md）：
 *   - MutationObserver 不全量监听 document.body，限定到主区域 + 节流
 *   - 注入后通过元素自身 dataset.xhsHelperInjected = '1' 防重
 */

(function initInlineButtons() {
  if (window.__XHS_INLINE_BUTTONS_INITED__) return;
  window.__XHS_INLINE_BUTTONS_INITED__ = true;

  // ============================================================
  // 扩展上下文失效保护
  // ============================================================

  /** 标记扩展 context 已失效（chrome 重载扩展后旧 content script 不再有效） */
  let isContextInvalid = false;

  /**
   * 判断错误是否为"扩展上下文失效"
   * @param {Error|null} e
   * @returns {boolean}
   */
  function isInvalidatedContextError(e) {
    return !!e && typeof e.message === 'string' && e.message.includes('Extension context invalidated');
  }

  /**
   * 包装 chrome.runtime.sendMessage，捕获 context invalidated 错误时设标记 + 静默退出
   * callback 在 invalidated / 同步抛错 / 正常响应时都会被调用一次（保证外部 disabled 等状态能恢复）
   * @param {Object} msg - 消息内容
   * @param {Function} [callback] - 响应回调，invalidated 时收到 null
   */
  function safeSendMessage(msg, callback) {
    const cb = callback || (() => { void chrome.runtime.lastError; });
    if (isContextInvalid || !chrome.runtime?.id) {
      isContextInvalid = true;
      cb(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, cb);
    } catch (e) {
      if (isInvalidatedContextError(e)) {
        isContextInvalid = true;
        cb(null);
        return;
      }
      console.warn('[XHS Helper] sendMessage 失败:', e.message);
      cb(null);
    }
  }

  // ============================================================
  // 常量
  // ============================================================

  /** 注入按钮通用前缀（class & dataset） */
  const PREFIX = 'xhs-helper-inline-';
  /** "已采集 ✓" 反馈持续时间（毫秒）·从 800 拉长，给用户更多确认时间 */
  const FEEDBACK_MS = 1600;
  /** MutationObserver 重扫节流间隔（毫秒） */
  const SCAN_THROTTLE_MS = 400;
  /** SPA URL 变化轮询间隔（fallback，主依靠 PAGE_TYPE_CHANGED） */
  const URL_POLL_MS = 800;
  /** 容器 DOM dataset 标记，防止重复注入 */
  const INJECTED_FLAG = 'xhsHelperInjected';
  /** 锚点连续找不到几次后弹出兜底提示（每次扫描节流 ~400ms，6 次 ≈ 2.4 秒） */
  const FALLBACK_WARN_AFTER = 6;
  /** 兜底提示自动消失时长（毫秒） */
  const FALLBACK_TIP_DURATION = 8000;

  // ============================================================
  // 媒体角标（A1/A2 · 单图/单视频下载按钮）相关常量
  // ============================================================

  /** 在媒体宿主容器上添加的 class，CSS 据此把 position 设为 relative */
  const MEDIA_HOST_CLASS = 'xhs-helper-media-host';
  /** 单图/单视频下载按钮的 class */
  const MEDIA_BTN_CLASS = 'xhs-helper-media-download-btn';
  /** 宿主 dataset 标记位（防止同一容器重复注入） */
  const MEDIA_INJECTED_FLAG = 'xhsHelperMediaInjected';
  /** 媒体元素最小尺寸阈值（小于此阈值视为头像、表情、装饰图，跳过） */
  const MEDIA_MIN_SIZE_PX = 200;
  /** 视为有效来源的媒体 URL 域名白名单（fragment 检查） */
  const MEDIA_URL_HOST_PATTERN = /xhscdn|xiaohongshu/i;

  /**
   * 4 个注入器配置
   * - id：注入器唯一标识
   * - showOn：在哪些 pageType 触发（多页面共用 feed 注入器时是数组）
   * - findAnchor：返回锚点 element（找不到返回 null，可抛异常）
   * - inject：把按钮挂载到锚点上（自行决定位置/插入策略）
   * - target：ACTIVE_COLLECT 的 target 字段
   * - label：按钮可见文案
   * - title：hover tooltip
   */
  const INJECTORS = [
    // 评论区标题旁的独立"采集评论"按钮已删除（2026-05-12）—— 与详情页 4 按钮组里的"评论"重复
    {
      // 仅搜索结果页显示——空白页没有搜索词，采下拉词无意义（用户反馈 2026-05-12）
      id: 'search-keyword',
      showOn: ['search-page'],
      target: 'keyword',
      label: '下拉词',
      title: '采集当前搜索词的一组下拉词到中转站',
      findAnchor: findSearchToolbarAnchor,
      inject: defaultPrependInject,
    },
    {
      id: 'search-creators',
      showOn: ['search-page'],
      target: 'search-creators',
      label: '本页用户',
      title: '采集当前用户搜索结果中的公开卡片摘要',
      findAnchor: findSearchToolbarAnchor,
      inject: defaultPrependInject,
    },
    {
      id: 'page-notes',
      showOn: ['search-page', 'empty-page'],
      target: 'page-notes',
      label: '本页笔记',
      title: '采集当前可见 feed 笔记到中转站',
      findAnchor: findFeedToolbarAnchor,
      inject: defaultPrependInject,
    },
    // 笔记详情弹窗 · 标题下方注入 4 按钮组（multi 模式）
    // 锚点：findNoteTitleAnchor（兼容性最广 —— 小红书 DOM 类名常改，但标题元素稳定存在）；
    // 布局靠 CSS 加固（width/flex-basis/z-index/clear 配 !important）避免被父级 flex 挤压
    {
      id: 'note-actions',
      showOn: ['note-detail'],
      multi: [
        { target: 'note-images', label: '图片', title: '把当前笔记的图片 URL 入中转站' },
        { target: 'note-text', label: '文案', title: '把当前笔记的标题与正文入中转站' },
        { target: 'comments', label: '评论', title: '采集当前笔记的评论到中转站' },
        { target: 'note-full', label: '全部', title: '采集完整笔记数据到中转站（图片 + 文案 + 评论）' },
      ],
      findAnchor: findNoteTitleAnchor,
    },
    // 博主主页 · 资料卡下方注入 3 按钮组（multi 模式）
    // 三个按钮对齐需求文档 §4：博主资料 / 博主帖子列表 / 博主完整帖子
    // multiInject 用专用策略：从 anchor 向上找跨整宽容器，避免被博主信息卡的 flex 横向布局挤到右侧
    {
      id: 'creator-actions',
      showOn: ['profile'],
      multiInject: injectCreatorActions,
      multi: [
        { target: 'creator-profile', label: '资料', title: '采集博主资料（昵称/性别/简介/粉丝/获赞 + 近 20 篇标题）' },
        { target: 'creator-notes', label: '笔记列表', title: '采集笔记列表元数据：标题/封面/点赞/发布时间（不含正文与配图）' },
        { target: 'creator-notes', label: '笔记列表（含内容）', title: '采集笔记列表 + 自动进详情拿正文与配图（耗时翻倍）', options: { withDetail: true } },
      ],
      findAnchor: findProfileHeaderAnchor,
    },
  ];

  // ============================================================
  // 状态（闭包封装）
  // ============================================================

  /** 当前页面类型与上下文 */
  const state = {
    pageType: 'unsupported',
    searchToolbarAnchor: null,
    /** MutationObserver 实例 */
    observer: null,
    observedRoots: [],
    urlPollTimer: null,
    /** 上次扫描时间，节流用 */
    lastScanAt: 0,
    /** scan() 待执行的延迟句柄 */
    pendingScanTimer: null,
    /** 上次记录的 URL（fallback 检测 SPA 路由变化用） */
    lastUrl: location.href,
    /** 锚点连续失败计数（按 pageType 维度，切页清零） */
    consecutiveFailedScans: 0,
    /** 当前 pageType 是否已弹过兜底提示（弹过不再骚扰） */
    fallbackTipShown: false,
    /** 兜底提示 DOM 引用 */
    fallbackTipEl: null,
    /** 兜底提示自动隐藏定时器 */
    fallbackTipTimer: null,
  };

  // ============================================================
  // 锚点查找（每个 finder 都用 try-catch 兜底）
  // ============================================================

  /**
   * 找笔记详情弹窗的根容器（用作其他 finder 的搜索范围）
   * @returns {HTMLElement|null}
   */
  function findNoteDetailScope() {
    const candidates = [
      '#noteContainer',
      '.note-detail-mask',
      '.note-container',
      '.note-detail-page',
      '[class*="note-detail-mask"]',
      '[class*="noteContainer"]',
    ];
    for (const sel of candidates) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch (e) { /* selector 无效就跳过 */ }
    }
    return null;
  }

  /**
   * 帖子详情评论区标题（"评论 N" / "共 N 条评论"）— 注入"采集评论"按钮
   * @returns {HTMLElement|null}
   */
  function findCommentsHeaderAnchor() {
    try {
      const candidates = [
        '.comments-container .total',
        '.comments-container .comments-title',
        '.note-scroller .total',
        '.comments-el .total',
        '[class*="comments"] [class*="total"]',
        '[class*="comment"] [class*="title"]',
      ];
      for (const sel of candidates) {
        try {
          const el = document.querySelector(sel);
          if (el && el.parentElement) return el.parentElement;
        } catch (e) { /* selector 无效就跳过 */ }
      }
      // fallback：基于"共 N 条评论" / "评论 N" 文本查找
      const scope = findNoteDetailScope() || document;
      const candidatesEl = scope.querySelectorAll('div, span, h3, h4, p');
      for (const el of candidatesEl) {
        if (el.children.length > 1) continue;
        const t = (el.textContent || '').trim();
        if (/^共\s*[\d,]+\s*条评论$/.test(t) || /^评论\s*\(?\s*[\d,]+\s*\)?$/.test(t)) {
          return el.parentElement || el;
        }
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findCommentsHeaderAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * 博主主页 · 「N 关注 / N 粉丝 / N 获赞与收藏」统计行
   * 用作 creator-actions 按钮组的首选锚点 —— 用户指定要把按钮放在这一行的正下方
   * 策略：在 .user-page 内找同时含"关注/粉丝/获赞"三关键词的最叶子文本块
   * @returns {HTMLElement|null}
   */
  function findProfileStatsAnchor() {
    try {
      const scope = document.querySelector('.user-page') || document;
      const all = scope.querySelectorAll('div, span, section, p');
      let best = null;
      let bestDescendants = Infinity;
      for (const el of all) {
        const t = (el.textContent || '').trim();
        if (!t || t.length > 120) continue;
        if (!(/关注/.test(t) && /粉丝/.test(t) && /获赞/.test(t))) continue;
        const n = el.querySelectorAll('*').length;
        if (n < bestDescendants) {
          best = el;
          bestDescendants = n;
        }
      }
      return best;
    } catch (e) {
      console.warn('[XHS Helper] findProfileStatsAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * 博主主页 · 「笔记 / 收藏」tab 容器
   * 用作 creator-actions 按钮组的参照锚点 —— 把按钮组插到 tabs 之前，
   * 处在博主信息卡与笔记网格之间独立一行（block 容器，不被 flex 挤压）
   * @returns {HTMLElement|null}
   */
  function findProfileTabsAnchor() {
    try {
      const cssCandidates = [
        '.user-page .reds-tabs-list',
        '.user-page [class*="reds-tabs"]',
        '.user-page [class*="tabs"]',
        '[class*="user-page"] [class*="tabs"]',
      ];
      for (const sel of cssCandidates) {
        try {
          const el = document.querySelector(sel);
          if (el) return el;
        } catch (e) { /* selector 无效跳过 */ }
      }
      // fallback：找文本「笔记」且兄弟有「收藏」的容器
      const all = document.querySelectorAll('div, span, li, button, a');
      for (const el of all) {
        if (el.children.length > 1) continue;
        const t = (el.textContent || '').trim();
        if (t !== '笔记') continue;
        const sibs = el.parentElement ? Array.from(el.parentElement.children) : [];
        for (const sib of sibs) {
          if (sib !== el && (sib.textContent || '').trim() === '收藏') {
            return el.parentElement;
          }
        }
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findProfileTabsAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * 个人主页头像/昵称区 — 注入"采集资料"按钮
   * @returns {HTMLElement|null}
   */
  function findProfileHeaderAnchor() {
    try {
      const candidates = [
        '.user-page .user-info',
        '.user-page .info',
        '[class*="profile-info"]',
        '.user-info .basic-info',
        '.user-info',
      ];
      for (const sel of candidates) {
        const el = document.querySelector(sel);
        if (el) return el;
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findProfileHeaderAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * 笔记详情弹窗 — 标题元素，4 按钮组将插入标题下方
   * @returns {HTMLElement|null}
   */
  function findNoteTitleAnchor() {
    try {
      const cssCandidates = [
        '#noteContainer #detail-title',
        '#noteContainer .title',
        '#noteContainer .note-content .title',
        '.note-detail-mask #detail-title',
        '.note-detail-mask .title',
        '.note-scroller .title',
        '[class*="note-content"] [class*="title"]:not([class*="comments"])',
        '[class*="noteContainer"] [class*="title"]:not([class*="comments"])',
        '.note-content .note-title',
      ];
      for (const sel of cssCandidates) {
        try {
          const el = document.querySelector(sel);
          if (el && el.parentElement && (el.textContent || '').trim().length > 0) return el;
        } catch (e) { /* selector 无效就跳过 */ }
      }
      // fallback：在弹窗范围内，找紧邻作者卡之后的第一段较长文本块（标题）
      const scope = findNoteDetailScope();
      if (!scope) return null;
      // 找含「作者卡」候选祖先，从它的下一个兄弟节点开始查找标题
      const authorImg = scope.querySelector('img, .reds-image, [class*="avatar"]');
      if (!authorImg) return null;
      let authorCard = authorImg.parentElement;
      let depth = 0;
      while (authorCard && depth < 6) {
        if (authorCard.nextElementSibling && (authorCard.nextElementSibling.textContent || '').trim().length > 4) {
          return authorCard.nextElementSibling;
        }
        authorCard = authorCard.parentElement;
        depth++;
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findNoteTitleAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * 笔记详情弹窗 — 作者卡片附近（保留作旧 fallback，本轮 INJECTOR 不再使用）
   * @returns {HTMLElement|null}
   */
  function findNoteDetailHeaderAnchor() {
    try {
      const cssCandidates = [
        '#noteContainer .author-wrapper',
        '.note-detail-mask .author-wrapper',
        '.note-scroller .author-wrapper',
        '.note-detail-page .author-wrapper',
        '#noteContainer .interaction-container',
        '#noteContainer .info',
        '[class*="note-detail"] [class*="author-wrapper"]',
        '[class*="author-wrapper"]',
        '[class*="author-info"]',
        '[class*="noteContainer"] [class*="author"]',
        '.note-content .author',
      ];
      for (const sel of cssCandidates) {
        try {
          const el = document.querySelector(sel);
          if (el && el.parentElement) return el;
        } catch (e) { /* selector 无效就跳过 */ }
      }
      // fallback：在弹窗范围内，从「关注/已关注」按钮反向找含头像的作者卡容器
      const scope = findNoteDetailScope();
      if (!scope) return null;
      const followBtns = scope.querySelectorAll('button, [role="button"], .reds-button, [class*="follow"]');
      const followTexts = new Set(['关注', '已关注', '相互关注', '取消关注', '+ 关注']);
      for (const btn of followBtns) {
        const text = (btn.textContent || '').trim();
        if (!followTexts.has(text)) continue;
        let cur = btn.parentElement;
        let depth = 0;
        while (cur && cur !== scope && depth < 8) {
          const hasAvatar = !!cur.querySelector('img, .reds-image, [class*="avatar"]');
          if (hasAvatar) return cur;
          cur = cur.parentElement;
          depth++;
        }
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findNoteDetailHeaderAnchor 异常:', e.message);
      return null;
    }
  }

  /**
   * Feed 顶部 — 注入"采集本页笔记"按钮（插入到 feed 容器前）
   * @returns {HTMLElement|null}
   */
  function findFeedToolbarAnchor() {
    try {
      const candidates = [
        '#exploreFeeds',
        '.feeds-container',
        '.feeds-page .feeds-container',
        '.note-list',
        '.search-result-container .feeds-container',
        '[class*="feeds"][class*="container"]',
      ];
      for (const sel of candidates) {
        const el = document.querySelector(sel);
        if (el && el.parentElement) return el;
      }
      return null;
    } catch (e) {
      console.warn('[XHS Helper] findFeedToolbarAnchor 异常:', e.message);
      return null;
    }
  }

  function isSearchUserTab() {
    return document.querySelector('.content-container .channel.active')?.textContent.trim() === '用户';
  }

  function findSearchToolbarAnchor() {
    return isSearchUserTab() ? document.querySelector('.search-layout__bottom') : findFeedToolbarAnchor();
  }

  // ============================================================
  // 注入策略
  // ============================================================

  /**
   * 前置策略：把按钮放在 anchor 之前（用于 feed 顶部）
   * @param {HTMLElement} anchor
   * @param {HTMLButtonElement} btn
   */
  function defaultPrependInject(anchor, btn) {
    // 搜索与笔记操作共用 feed 前的工具栏，避免宿主搜索框更新覆盖按钮内容。
    let toolbar = anchor.previousElementSibling;
    if (!toolbar || !toolbar.classList.contains(PREFIX + 'feed-toolbar')) {
      toolbar = document.createElement('div');
      toolbar.className = PREFIX + 'feed-toolbar';
      anchor.parentElement.insertBefore(toolbar, anchor);
    }
    toolbar.appendChild(btn);
  }

  /**
   * Multi 注入策略：把按钮组放在作者卡片之后，独立一行
   * @param {HTMLElement} anchor - 作者卡片元素
   * @param {Object} cfg - INJECTOR cfg（含 multi 数组）
   */
  function injectNoteActions(anchor, cfg) {
    const group = document.createElement('div');
    group.className = PREFIX + 'note-actions';
    group.dataset.injector = cfg.id;
    group.dataset[INJECTED_FLAG] = '1';
    for (const sub of cfg.multi) {
      group.appendChild(buildMultiButton(cfg.id, sub));
    }
    if (anchor.parentElement) {
      anchor.parentElement.insertBefore(group, anchor.nextSibling);
    } else {
      anchor.appendChild(group);
    }
  }

  /** 博主主页按钮组寻找跨整宽祖先时要求的最小宽度（px）—— 小红书博主主区一般 >= 800 */
  const CREATOR_HOST_MIN_WIDTH = 500;
  /** 向上找祖先的最大层级，防止跑到 body */
  const CREATOR_HOST_MAX_DEPTH = 8;

  /**
   * 从 start 向上查父级 computed style，找第一个父级是 flex-direction:column / column-reverse
   * 或 display:block 的祖先（即该祖先在视觉上独占一行）。配合 sibling 插入，
   * 让按钮组也独占一行 —— 解决"父级 flex 横向把按钮挤到 stats 右侧"
   * @param {HTMLElement} start - 起点（如 stats 行）
   * @returns {HTMLElement|null} 该祖先，未找到返回 start（兜底）
   */
  function findFirstColumnAncestor(start) {
    let cur = start;
    let depth = 0;
    while (cur && depth < CREATOR_HOST_MAX_DEPTH) {
      const parent = cur.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) return cur;
      try {
        const cs = getComputedStyle(parent);
        if (cs.display === 'flex') {
          const fd = cs.flexDirection;
          if (fd === 'column' || fd === 'column-reverse') return cur; // 父是 column → cur 独立一行
          // 否则 row flex，继续向上
        } else if (cs.display !== 'inline' && cs.display !== 'inline-block' && cs.display !== 'inline-flex') {
          // block / grid / 其他 → cur 在父级内独占一行
          return cur;
        }
      } catch (e) { /* iframe 等异常忽略 */ }
      cur = parent;
      depth++;
    }
    return cur;
  }

  /**
   * Creator-actions 专用注入
   * 优先把按钮组插到"笔记/收藏"tab 容器**之前**——这是博主区下方独立 block，
   * 不会被博主信息卡的 flex 布局挤到中间居中（v1 用 header 祖先策略时按钮会飘在中间）
   * 找不到 tabs 时回退到 header 祖先 sibling 策略
   * inline style 用 setProperty('!important') 强制 width:100%，突破 stylesheet 优先级
   * @param {HTMLElement} anchor - findProfileHeaderAnchor 找到的资料元素（仅作 fallback 参照）
   * @param {Object} cfg
   */
  function injectCreatorActions(anchor, cfg) {
    // 双层结构强制换行：
    //   - 外层 row：display:block + width:100% + flex:1 0 100% + grid-column:1/-1 + order:999
    //     多种 layout（flex/grid/block）下都能撑满整行 → 解决"父级 nowrap 把按钮挤到 stats 右侧"
    //   - 内层 inner：display:flex 横向排列按钮
    const group = document.createElement('div');
    group.className = PREFIX + 'note-actions ' + PREFIX + 'creator-actions-row';
    group.dataset.injector = cfg.id;
    group.dataset[INJECTED_FLAG] = '1';
    const rowEnforce = {
      display: 'block',
      width: '100%',
      'min-width': '100%',
      'max-width': '100%',
      flex: '1 0 100%',
      'flex-basis': '100%',
      'grid-column': '1 / -1',
      margin: '12px 0 0',
      padding: '0',
      'box-sizing': 'border-box',
      clear: 'both',
      position: 'relative',
      'z-index': '1',
      order: '999',
    };
    Object.entries(rowEnforce).forEach(([k, v]) => group.style.setProperty(k, v, 'important'));

    const inner = document.createElement('div');
    const innerEnforce = {
      display: 'flex',
      'flex-wrap': 'wrap',
      gap: '6px',
      'justify-content': 'flex-start',
      'align-items': 'center',
      width: '100%',
    };
    Object.entries(innerEnforce).forEach(([k, v]) => inner.style.setProperty(k, v, 'important'));
    for (const sub of cfg.multi) {
      inner.appendChild(buildMultiButton(cfg.id, sub));
    }
    group.appendChild(inner);

    // 最高优先级：紧贴「N 关注 / N 粉丝 / N 获赞与收藏」统计行下方（用户指定位置 2026-05-12）
    // 用 findFirstColumnAncestor 向上找到独占一行的祖先（统计行本身的 parent 通常是 flex 横向）
    // 把 group 作为该祖先的下一个 sibling，保证独占一行不被并排挤压
    const statsRow = findProfileStatsAnchor();
    if (statsRow) {
      const host = findFirstColumnAncestor(statsRow);
      if (host && host.parentElement) {
        host.parentElement.insertBefore(group, host.nextSibling);
        return;
      }
    }
    // 次选：插到「笔记 / 收藏」tab 容器之前
    const tabs = findProfileTabsAnchor();
    if (tabs && tabs.parentElement) {
      tabs.parentElement.insertBefore(group, tabs);
      return;
    }
    // 回退：向上找首个跨整宽祖先，作为 sibling 插入
    let host = anchor;
    let depth = 0;
    while (host && depth < CREATOR_HOST_MAX_DEPTH) {
      if (host.offsetWidth >= CREATOR_HOST_MIN_WIDTH) break;
      host = host.parentElement;
      depth++;
    }
    if (host && host.parentElement && host !== document.body && host !== document.documentElement) {
      host.parentElement.insertBefore(group, host.nextSibling);
      return;
    }
    // 最终兜底
    if (anchor && anchor.parentElement) {
      anchor.parentElement.insertBefore(group, anchor.nextSibling);
    } else if (anchor) {
      anchor.appendChild(group);
    }
  }

  /**
   * 构建按钮组中的单按钮
   * @param {string} parentId - 父注入器 id
   * @param {{target: string, label: string, title: string}} sub - 子按钮配置
   * @returns {HTMLButtonElement}
   */
  function buildMultiButton(parentId, sub) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = PREFIX + 'btn ' + PREFIX + 'btn--multi';
    btn.dataset.target = sub.target;
    btn.dataset.injector = parentId + ':' + sub.target;
    btn.title = sub.title;
    btn.dataset[INJECTED_FLAG] = '1';

    const icon = document.createElement('span');
    icon.className = PREFIX + 'icon';
    icon.textContent = '📥';
    btn.appendChild(icon);

    const label = document.createElement('span');
    label.className = PREFIX + 'label';
    label.textContent = sub.label;
    btn.appendChild(label);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 把 sub.options（如 creator-notes 的 withDetail）一并传给 onBtnClick，
      // 否则会丢失子按钮的特殊配置（修 2026-05-12：之前"笔记列表（含内容）"和"笔记列表"行为相同）
      onBtnClick(btn, { target: sub.target, options: sub.options });
    });

    return btn;
  }

  // ============================================================
  // 按钮构建
  // ============================================================

  /**
   * 创建一个内嵌采集按钮
   * @param {Object} cfg - INJECTORS 单项
   * @returns {HTMLButtonElement}
   */
  function buildButton(cfg) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = PREFIX + 'btn';
    btn.dataset.target = cfg.target;
    btn.dataset.injector = cfg.id;
    btn.title = cfg.title;
    btn.dataset[INJECTED_FLAG] = '1';

    const icon = document.createElement('span');
    icon.className = PREFIX + 'icon';
    icon.textContent = '📥';
    btn.appendChild(icon);

    const label = document.createElement('span');
    label.className = PREFIX + 'label';
    label.textContent = cfg.label;
    btn.appendChild(label);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onBtnClick(btn, cfg);
    });

    return btn;
  }

  /** toast 持续展示时长 */
  const TOAST_SUCCESS_MS = 4000;
  const TOAST_ERROR_MS = 3500;
  /** target → 按下时的状态文案 */
  const TARGET_PENDING_DESC = {
    'note-images': '正在获取图片 URL',
    'note-text': '正在获取标题与正文',
    'note-full': '正在获取完整笔记数据',
    'comments': '正在采集评论...',
    'creator-profile': '正在获取博主资料',
    'creator-notes': '正在采集博主笔记...',
    'creator-full': '正在采集博主资料 + 笔记',
    'page-notes': '正在采集本页笔记',
    'search-creators': '正在采集本页用户',
    'keyword': '正在采集下拉词',
  };

  /**
   * 按钮点击：发 ACTIVE_COLLECT，立即弹 toast，1.5s 后异步刷新 summary
   * @param {HTMLButtonElement} btn
   * @param {Object} cfg
   */
  function onBtnClick(btn, cfg) {
    if (btn.classList.contains(PREFIX + 'btn--success')) return;
    btn.disabled = true;
    const labelEl = btn.querySelector('.' + PREFIX + 'label');
    const originalLabel = labelEl ? labelEl.textContent : '';
    const pendingDesc = TARGET_PENDING_DESC[cfg.target] || '采集中...';
    showToast('采集中', pendingDesc, 'pending', 0);
    // cfg.options 携带 target 级别的额外参数（如 withDetail），由 service-worker 透传给 active-collector
    const options = { ...(cfg.options || {}) };
    if (cfg.target === 'search-creators' && typeof window.__xhsHelperCollectSearchCreators === 'function') {
      options.creators = window.__xhsHelperCollectSearchCreators();
    }
    // page-notes 场景需要把当前 XHS 排序筛选项 + DOM 可见卡片（noteId + 展示数字）一并提交
    // SW 据此把入库的笔记严格限制为"页面上看得见的那些"，且按展示数字反推 sortBy
    if (cfg.target === 'page-notes') {
      if (typeof window.__xhsHelperDetectSortBy === 'function') {
        try { options.sortBy = window.__xhsHelperDetectSortBy(); } catch (e) { /* 检测失败回落 general */ }
      }
      if (typeof window.__xhsHelperCollectFeedNoteCards === 'function') {
        try {
          const cards = window.__xhsHelperCollectFeedNoteCards(0);
          options.visibleNoteCards = cards;
          options.visibleNoteIds = cards.map(c => c.noteId);
        } catch (e) { /* DOM 读取失败回落空集 */ }
      }
    }
    // 按 target 读对应场景的采集数量（设置 modal 三个独立配置）
    // 同时博主页 / 搜索发现页 都探测 DOM 可见 noteId 列表 —— 让"采当前页面最新的笔记"语义一致
    const COUNT_AWARE_TARGETS = new Set([
      'page-notes', 'comments', 'note-full', 'search-creators',
      'creator-notes', 'creator-full',
    ]);
    const DOM_VISIBLE_TARGETS = new Set(['creator-notes', 'creator-full']);
    if (DOM_VISIBLE_TARGETS.has(cfg.target) && typeof window.__xhsHelperCollectFeedNoteCards === 'function') {
      try {
        const cards = window.__xhsHelperCollectFeedNoteCards(0);
        options.visibleNoteCards = cards;
        options.visibleNoteIds = cards.map(c => c.noteId);
      } catch (e) { /* DOM 探测失败回落默认行为 */ }
    }
    if (COUNT_AWARE_TARGETS.has(cfg.target)) {
      readCollectCount(cfg.target, (count) => {
        if (count > 0) options.count = count;
        sendActiveCollect(btn, labelEl, originalLabel, cfg, options);
      });
      return;
    }
    // keyword 场景：搜索框有关键词时，先模拟一次 input 事件让小红书重新拉取下拉候选，
    // 等 1.5s API 命中 → SW 收到 searchSuggest → pendingSearchSuggest 落库 → 再 ACTIVE_COLLECT 收集
    // 这样用户不必"重新清空再输入"也能直接采下拉词
    if (cfg.target === 'keyword') {
      const keyword = triggerSearchSuggestRefresh();
      if (keyword) options.searchKeyword = keyword;
      const delay = keyword ? KEYWORD_REFRESH_WAIT_MS : 0;
      setTimeout(() => sendActiveCollect(btn, labelEl, originalLabel, cfg, options), delay);
      return;
    }
    sendActiveCollect(btn, labelEl, originalLabel, cfg, options);
  }

  /** 触发搜索下拉刷新后等待 API 返回的延迟（毫秒）—— XHS 内部一般 ~500ms 防抖 + 网络 */
  const KEYWORD_REFRESH_WAIT_MS = 1500;

  /**
   * 找到当前页搜索输入框 + 派发 focus/input 事件，触发小红书重新拉取下拉候选 API
   * 用法：用户搜索框有内容但下拉已关闭时，点"采下拉词"前先把候选刷一次出来
   * @returns {string} 触发时的搜索词；找不到输入框或值为空返回空字符串
   */
  function triggerSearchSuggestRefresh() {
    try {
      const input = document.querySelector(
        '#search-input, #search-input-in-feeds, textarea[placeholder*="搜索"], input[type="search"], input[placeholder*="搜索"], header input[type="text"], .search-bar input',
      );
      if (!input || !(input.value && input.value.trim())) return '';
      const keyword = input.value.trim();
      input.focus();
      // 派发 input 事件：Vue v-model / XHS 防抖回调都监听这个事件 → 触发下拉 API
      input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      return keyword;
    } catch (e) {
      console.warn('[XHS Helper] triggerSearchSuggestRefresh 失败:', e.message);
      return '';
    }
  }

  /** target → 对应的 chrome.storage.local key（设置 modal 按场景独立存值） */
  const TARGET_COUNT_KEY_MAP = {
    'page-notes': 'xhs_count_feed',
    'search-creators': 'xhs_count_creator',
    'comments': 'xhs_count_comments',
    'note-full': 'xhs_count_comments',
    'creator-notes': 'xhs_count_creator',
    'creator-full': 'xhs_count_creator',
  };

  /**
   * 异步读取对应 target 的采集数量（按场景独立 —— 评论 / feed / 博主）
   * @param {string} target - ACTIVE_COLLECT 的 target
   * @param {(count: number) => void} cb - 读取完成回调；读不到时回调 0（SW 端按 0 处理 = 不限）
   */
  function readCollectCount(target, cb) {
    const key = TARGET_COUNT_KEY_MAP[target];
    if (!key) { cb(0); return; }
    try {
      chrome.storage.local.get(key, (r) => {
        void chrome.runtime.lastError;
        const n = parseInt(r?.[key], 10);
        cb(Number.isFinite(n) && n > 0 ? n : 0);
      });
    } catch (e) {
      if (isInvalidatedContextError(e)) isContextInvalid = true;
      cb(0);
    }
  }

  /**
   * 实际发起 ACTIVE_COLLECT 的子流程（从 onBtnClick 拆出，方便 page-notes 异步读 count 后调用）
   * @param {HTMLButtonElement} btn
   * @param {HTMLElement|null} labelEl
   * @param {string} originalLabel
   * @param {Object} cfg
   * @param {Object} options
   */
  function sendActiveCollect(btn, labelEl, originalLabel, cfg, options) {
    safeSendMessage({ type: 'ACTIVE_COLLECT', target: cfg.target, options }, (res) => {
      btn.disabled = false;
      if (isContextInvalid) {
        updateToast('扩展已重载', '请刷新页面继续使用', 'error', TOAST_ERROR_MS);
        return;
      }
      if (chrome.runtime.lastError || !res?.ok) {
        const error = chrome.runtime.lastError?.message || res?.error || '未收到采集响应';
        console.warn('[XHS Helper] inline ACTIVE_COLLECT 失败:', error);
        updateToast('采集失败', error, 'error', TOAST_ERROR_MS);
        return;
      }
      // keyword 类同步返回 added 数量：added=0 视为失败，不能显示绿色 ✓（视觉矛盾）
      // 必须先判定 keyword 分支再决定是否 showFeedback
      if (cfg.target === 'keyword' && typeof res?.added === 'number') {
        if (res.added > 0) {
          showFeedback(btn, labelEl, originalLabel);
          updateToast('已采下拉词 ✓', `本次入 ${res.added} 个词`, 'success', TOAST_SUCCESS_MS);
        } else {
          // 不调 showFeedback，按钮保持原态
          updateToast(
            '没采到下拉词',
            '请点击搜索框 → 重新输入关键词 → 等下拉框弹出 → 再点本按钮',
            'error',
            TOAST_ERROR_MS,
          );
        }
        return;
      }
      if (cfg.target === 'search-creators') {
        showFeedback(btn, labelEl, originalLabel);
        updateToast('已采集用户', `已处理 ${res.processed} 条公开卡片摘要`, 'success', TOAST_SUCCESS_MS);
        return;
      }
      // 后台确认的是任务已启动；实际结果和进度在侧边栏展示。
      showFeedback(btn, labelEl, originalLabel, '已发起 ✓');
      updateToast('已发起采集', '可在侧边栏查看进度和结果', 'success', TOAST_SUCCESS_MS);
    });
  }

  // ============================================================
  // Toast 反馈（页面右上角悬浮提示）
  // ============================================================

  /**
   * toast 单例状态
   * @type {{ el: HTMLElement|null, timer: number|null, titleEl: HTMLElement|null, descEl: HTMLElement|null }}
   */
  const toastState = { el: null, timer: null, titleEl: null, descEl: null };

  /**
   * 懒创建 toast 元素并返回单例引用
   * @returns {HTMLElement}
   */
  function ensureToastElement() {
    if (toastState.el && document.body.contains(toastState.el)) return toastState.el;
    const el = document.createElement('div');
    el.className = 'xhs-helper-toast';
    const titleEl = document.createElement('div');
    titleEl.className = 'xhs-helper-toast-title';
    el.appendChild(titleEl);
    const descEl = document.createElement('div');
    descEl.className = 'xhs-helper-toast-desc';
    el.appendChild(descEl);
    document.body.appendChild(el);
    toastState.el = el;
    toastState.titleEl = titleEl;
    toastState.descEl = descEl;
    return el;
  }

  /**
   * 设置 toast variant（success / error / pending）
   * @param {HTMLElement} el
   * @param {'success'|'error'|'pending'} variant
   */
  function applyToastVariant(el, variant) {
    el.classList.remove('xhs-helper-toast--success', 'xhs-helper-toast--error');
    if (variant === 'success') el.classList.add('xhs-helper-toast--success');
    else if (variant === 'error') el.classList.add('xhs-helper-toast--error');
  }

  /**
   * 显示 toast（首次或重新触发动画）
   * @param {string} title - 标题文案
   * @param {string} desc - 描述文案
   * @param {'success'|'error'|'pending'} variant - 视觉类型
   * @param {number} durationMs - 自动消失时长，0 表示不自动消失
   */
  function showToast(title, desc, variant, durationMs) {
    const el = ensureToastElement();
    applyToastVariant(el, variant);
    toastState.titleEl.textContent = title || '';
    toastState.descEl.textContent = desc || '';
    requestAnimationFrame(() => el.classList.add('is-visible'));
    clearTimeout(toastState.timer);
    if (durationMs > 0) {
      toastState.timer = setTimeout(() => {
        el.classList.remove('is-visible');
      }, durationMs);
    }
  }

  /**
   * 更新已有 toast（不重新触发动画）
   * @param {string} title
   * @param {string} desc
   * @param {'success'|'error'|'pending'} variant
   * @param {number} durationMs
   */
  function updateToast(title, desc, variant, durationMs) {
    if (!toastState.el || !document.body.contains(toastState.el)) {
      showToast(title, desc, variant, durationMs);
      return;
    }
    applyToastVariant(toastState.el, variant);
    toastState.titleEl.textContent = title || '';
    toastState.descEl.textContent = desc || '';
    toastState.el.classList.add('is-visible');
    clearTimeout(toastState.timer);
    if (durationMs > 0) {
      toastState.timer = setTimeout(() => {
        toastState.el.classList.remove('is-visible');
      }, durationMs);
    }
  }

  /**
   * "已采集 ✓" 闪现反馈
   * @param {HTMLButtonElement} btn
   * @param {HTMLElement|null} labelEl
   * @param {string} originalLabel
   * @param {string} [feedbackLabel]
   */
  function showFeedback(btn, labelEl, originalLabel, feedbackLabel = '已采集 ✓') {
    btn.classList.add(PREFIX + 'btn--success');
    if (labelEl) labelEl.textContent = feedbackLabel;
    setTimeout(() => {
      btn.classList.remove(PREFIX + 'btn--success');
      if (labelEl) labelEl.textContent = originalLabel;
    }, FEEDBACK_MS);
  }

  // ============================================================
  // 注入调度
  // ============================================================

  /**
   * 当前 pageType 下应该激活的注入器列表
   * @returns {Array}
   */
  function getActiveInjectors() {
    return INJECTORS.filter(cfg => cfg.showOn.includes(state.pageType)
      && (state.pageType !== 'search-page'
        || (cfg.id !== 'search-creators' || isSearchUserTab())
        && (cfg.id !== 'page-notes' || !isSearchUserTab())));
  }

  /**
   * 移除所有已注入按钮（包括 feed toolbar 包装、媒体角标）
   */
  function removeAllInjected() {
    const nodes = document.querySelectorAll(
      '.' + PREFIX + 'btn, .' + PREFIX + 'feed-toolbar, .' + PREFIX + 'note-actions, .' + MEDIA_BTN_CLASS,
    );
    nodes.forEach(n => n.remove());
    // 清理媒体宿主标记，下一次进入详情页能重新注入
    document.querySelectorAll('[data-xhs-helper-media-injected]').forEach(host => {
      host.classList.remove(MEDIA_HOST_CLASS);
      delete host.dataset[MEDIA_INJECTED_FLAG];
    });
  }

  /**
   * 检查页面上是否已经存在该 injector 注入的按钮
   * 对 multi 类型查 note-actions 容器；单按钮类型查 .btn[data-injector]
   * @param {Object} cfg
   * @returns {boolean}
   */
  function isInjected(cfg) {
    if (cfg.multi) {
      return !!document.querySelector(`.${PREFIX}note-actions[data-injector="${cfg.id}"]`);
    }
    return !!document.querySelector(
      `.${PREFIX}btn[data-injector="${cfg.id}"]`,
    );
  }

  // ============================================================
  // 评论数检测 · 0 条时置灰"评论"子按钮
  // ============================================================

  /**
   * 把 XHS 页面显示的数字文本（含中文/英文单位）解析为整数
   * 形如 "1234" / "1.3万" / "2.4k" / "1,234" / "5千"
   * @param {string} s
   * @returns {number} 解析失败返回 -1
   */
  function parseDisplayNumber(s) {
    if (!s) return -1;
    const t = String(s).trim().replace(/,/g, '');
    const wan = t.match(/^([\d.]+)\s*(?:万|w)$/i);
    if (wan) return Math.round(parseFloat(wan[1]) * 10000);
    const qian = t.match(/^([\d.]+)\s*(?:千|k)$/i);
    if (qian) return Math.round(parseFloat(qian[1]) * 1000);
    const n = parseFloat(t);
    return Number.isFinite(n) ? Math.round(n) : -1;
  }

  /**
   * 探测当前笔记详情页的评论数
   * 顺序：1) "暂无评论 / 还没有评论 / 没有评论" → 0
   *      2) "共 N 条评论" / "评论 N" → 提取数字
   *      3) 找不到 → -1（未知）
   * @returns {number} 评论数；-1 表示未探到（按"可点击"处理）
   */
  function detectNoteCommentCount() {
    try {
      const scope = findNoteDetailScope() || document;
      const candidates = scope.querySelectorAll('div, span, h3, h4, p');
      for (const el of candidates) {
        if (el.children.length > 1) continue;
        const t = (el.textContent || '').trim();
        if (!t) continue;
        if (/^(暂无评论|还没有评论|没有评论|说点什么\.{0,3})$/.test(t)) return 0;
        let m = t.match(/^共\s*([\d.,]+\s*(?:万|w|k|千)?)\s*条评论$/i);
        if (!m) m = t.match(/^评论\s*\(?\s*([\d.,]+\s*(?:万|w|k|千)?)\s*\)?$/i);
        if (m) {
          const n = parseDisplayNumber(m[1]);
          if (n >= 0) return n;
        }
      }
      return -1;
    } catch (e) {
      console.warn('[XHS Helper] detectNoteCommentCount 异常:', e.message);
      return -1;
    }
  }

  /**
   * 根据当前评论数刷新"评论"子按钮的 disabled / title
   * 0 条 → 置灰；> 0 或 未探到 → 可点击
   * @param {HTMLButtonElement} btn - 评论子按钮
   * @param {string} defaultTitle - 按钮原 title（恢复用）
   */
  function updateCommentBtnDisabled(btn, defaultTitle) {
    const count = detectNoteCommentCount();
    if (count === 0) {
      btn.disabled = true;
      btn.title = '当前帖子暂无评论';
      btn.dataset.zeroComments = '1';
    } else {
      btn.disabled = false;
      btn.title = defaultTitle || btn.title;
      delete btn.dataset.zeroComments;
    }
  }

  /**
   * 扫一遍页面上所有"评论"子按钮（一般只有一个），刷新它们的 disabled 状态
   * 每次 throttledScan 触发后调用，SPA 切换 / 评论数计数延迟渲染场景都能跟上
   */
  function refreshCommentButtonsState() {
    if (state.pageType !== 'note-detail') return;
    const btns = document.querySelectorAll(
      `.${PREFIX}btn--multi[data-target="comments"]`,
    );
    btns.forEach(btn => {
      // 若按钮当前 disabled 但不是"0 条评论"原因（即被 onBtnClick 标记为采集中），跳过
      // 避免 MutationObserver 重扫时把"采集中"状态意外恢复为可点
      if (btn.disabled && btn.dataset.zeroComments !== '1') return;
      const defaultTitle = btn.dataset.defaultTitle || btn.title;
      if (!btn.dataset.defaultTitle) btn.dataset.defaultTitle = defaultTitle;
      updateCommentBtnDisabled(btn, defaultTitle);
    });
  }

  // ============================================================
  // 媒体角标（A1/A2 · 单图/单视频下载按钮）
  // ============================================================

  /**
   * 从 img / video 元素提取可下载的媒体 URL
   * 图片：优先 src，其次 srcset 第一项；过滤非 xhscdn / xiaohongshu 域名（避头像/装饰图）
   * 视频：优先 src / currentSrc，其次 <source> 子节点
   * @param {HTMLElement} el - img 或 video 元素
   * @param {'image'|'video'} kind
   * @returns {string|null}
   */
  function resolveMediaUrl(el, kind) {
    if (kind === 'image') {
      let url = el.currentSrc || el.src || '';
      if (!url && el.srcset) {
        url = el.srcset.split(',')[0].trim().split(/\s+/)[0] || '';
      }
      if (!url) return null;
      if (!MEDIA_URL_HOST_PATTERN.test(url)) return null;
      return url;
    }
    if (kind === 'video') {
      let url = el.currentSrc || el.src || '';
      if (!url) {
        const source = el.querySelector('source');
        if (source) url = source.src || '';
      }
      if (!url) return null;
      return url;
    }
    return null;
  }

  /**
   * 给单个媒体元素（img / video）的最近父容器注入"下载到本地"按钮
   * 注入策略：把按钮 append 到 el.parentElement，仅在未定位时建立定位上下文
   *   （CSS 强制 position:relative，按钮自身 absolute 到右下角）
   * 跳过条件：
   *   1. 尺寸小于 MEDIA_MIN_SIZE_PX × MEDIA_MIN_SIZE_PX → 头像/表情/装饰图
   *   2. 父容器已注入过（dataset 标记）
   *   3. 无法解析出有效媒体 URL
   * @param {HTMLElement} el - img 或 video
   * @param {'image'|'video'} kind
   */
  function injectMediaButton(el, kind) {
    const host = el.parentElement;
    if (!host) return;
    if (host.dataset[MEDIA_INJECTED_FLAG] === '1') return;

    const rect = el.getBoundingClientRect();
    if (rect.width < MEDIA_MIN_SIZE_PX || rect.height < MEDIA_MIN_SIZE_PX) return;

    const url = resolveMediaUrl(el, kind);
    if (!url) return;

    // 只给未定位的容器建立定位上下文，不覆盖页面原有的 absolute/sticky 等布局。
    if (getComputedStyle(host).position === 'static') host.classList.add(MEDIA_HOST_CLASS);
    host.dataset[MEDIA_INJECTED_FLAG] = '1';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = MEDIA_BTN_CLASS;
    btn.dataset.kind = kind;
    btn.dataset.url = url;
    btn.title = kind === 'video' ? '下载视频到本地' : '下载图片到本地';
    btn.setAttribute('aria-label', btn.title);

    const icon = document.createElement('span');
    icon.className = MEDIA_BTN_CLASS + '__icon';
    icon.textContent = '⬇';
    btn.appendChild(icon);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 图片轮播可能复用 DOM 并替换 src，点击时重新读取当前媒体地址。
      btn.dataset.url = resolveMediaUrl(el, kind) || '';
      onMediaDownloadClick(btn);
    });

    host.appendChild(btn);
  }

  /**
   * 点击"下载本图/视频"按钮 → 让 service worker 调 chrome.downloads.download
   * 成功后短暂闪一下"✓"图标，失败弹 toast
   * @param {HTMLButtonElement} btn
   */
  function onMediaDownloadClick(btn) {
    const url = btn.dataset.url;
    const kind = btn.dataset.kind;
    if (!url) {
      showToast('下载失败', '当前媒体地址不可用', 'error', TOAST_ERROR_MS);
      return;
    }
    if (btn.disabled) return;
    btn.disabled = true;
    const iconEl = btn.querySelector('.' + MEDIA_BTN_CLASS + '__icon');
    safeSendMessage({ type: 'DOWNLOAD_MEDIA', url, kind }, (res) => {
      btn.disabled = false;
      if (isContextInvalid) {
        showToast('扩展已重载', '请刷新页面继续使用', 'error', TOAST_ERROR_MS);
        return;
      }
      if (chrome.runtime.lastError || !res || res.ok === false) {
        const errMsg = chrome.runtime.lastError?.message || res?.error || '未知错误';
        console.warn('[XHS Helper] 媒体下载失败:', errMsg);
        showToast('下载失败', errMsg, 'error', TOAST_ERROR_MS);
        return;
      }
      // 短暂闪烁 ✓ 表示已触发下载
      if (iconEl) {
        const prev = iconEl.textContent;
        iconEl.textContent = '✓';
        btn.classList.add(MEDIA_BTN_CLASS + '--success');
        setTimeout(() => {
          iconEl.textContent = prev;
          btn.classList.remove(MEDIA_BTN_CLASS + '--success');
        }, FEEDBACK_MS);
      }
    });
  }

  /**
   * 扫一遍详情弹窗内所有 img / video，给够大的媒体注入下载按钮
   * 仅在 pageType === 'note-detail' 时生效；
   * MutationObserver 节流触发本扫描，新增/换图时按需补注入
   */
  function scanMediaElements() {
    if (state.pageType !== 'note-detail') return;
    const scope = findNoteDetailScope();
    if (!scope) return;
    scope.querySelectorAll('img').forEach(img => injectMediaButton(img, 'image'));
    scope.querySelectorAll('video').forEach(v => injectMediaButton(v, 'video'));
  }

  /**
   * 主调度：按当前 pageType，扫一遍 INJECTORS，没注入就注入；
   * 详情页额外扫一遍媒体元素，注入单图/单视频下载角标。
   * 同时统计本轮未能注入的 injector 数，连续 FALLBACK_WARN_AFTER 次后弹出兜底提示
   */
  function scanAndInject() {
    if (state.pageType === 'search-page') {
      const anchor = findSearchToolbarAnchor();
      if (anchor !== state.searchToolbarAnchor) {
        document.querySelectorAll('.' + PREFIX + 'feed-toolbar').forEach(node => node.remove());
        state.searchToolbarAnchor = anchor;
      }
    } else {
      state.searchToolbarAnchor = null;
    }
    const actives = getActiveInjectors();
    if (actives.length === 0) {
      removeAllInjected();
      // 不支持页面无需统计失败
      state.consecutiveFailedScans = 0;
      return;
    }
    let unresolved = 0;
    for (const cfg of actives) {
      if (isInjected(cfg)) continue;
      let anchor;
      try {
        anchor = cfg.findAnchor();
      } catch (e) {
        console.warn('[XHS Helper] 内嵌按钮锚点抛错:', cfg.id, e.message);
        unresolved++;
        continue;
      }
      if (!anchor) {
        // 锚点找不到 → 静默退出（DOM 可能还没渲染，下次 MutationObserver 触发再试）
        unresolved++;
        continue;
      }
      try {
        if (cfg.multi) {
          // cfg.multiInject 可指定独立的 inject 策略（如 creator-actions 走 injectCreatorActions
          // 避免被博主信息卡的 flex 横向布局挤压），否则默认 sibling 插入
          const multiFn = cfg.multiInject || injectNoteActions;
          multiFn(anchor, cfg);
        } else {
          const btn = buildButton(cfg);
          cfg.inject(anchor, btn);
        }
      } catch (e) {
        console.warn('[XHS Helper] 内嵌按钮注入失败:', cfg.id, e.message);
        unresolved++;
      }
    }
    // 详情页媒体角标（A1/A2）—— 与 INJECTORS 并行的独立扫描
    scanMediaElements();
    // 详情页"评论"子按钮 0 条置灰：每次扫描都重新评估（评论计数可能延迟渲染）
    refreshCommentButtonsState();

    // 本轮没有遗留 → 清零；否则累加，并在达到阈值时一次性兜底
    if (unresolved === 0) {
      state.consecutiveFailedScans = 0;
    } else {
      state.consecutiveFailedScans++;
      if (
        state.consecutiveFailedScans >= FALLBACK_WARN_AFTER &&
        !state.fallbackTipShown
      ) {
        showFallbackTip();
      }
    }
  }

  /**
   * 显示一次性兜底提示气泡（当 inline 按钮无法注入到当前页面时）
   * 视觉：贴顶 fixed 黄底条，文案 + 关闭按钮，FALLBACK_TIP_DURATION 后自动消失
   * 用户点关闭按钮也立刻消失；切页面后下次失败可再次提示
   */
  function showFallbackTip() {
    state.fallbackTipShown = true;
    removeFallbackTip();
    const tip = document.createElement('div');
    tip.className = PREFIX + 'fallback-tip';
    tip.setAttribute('role', 'status');
    tip.setAttribute('aria-live', 'polite');

    const icon = document.createElement('span');
    icon.className = PREFIX + 'fallback-tip-icon';
    icon.textContent = '⚠';
    tip.appendChild(icon);

    const text = document.createElement('span');
    text.className = PREFIX + 'fallback-tip-text';
    text.textContent = '采集按钮未能注入当前页面，请使用右下角悬浮球的快捷面板';
    tip.appendChild(text);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = PREFIX + 'fallback-tip-close';
    close.setAttribute('aria-label', '关闭提示');
    close.textContent = '×';
    close.addEventListener('click', removeFallbackTip);
    tip.appendChild(close);

    document.body.appendChild(tip);
    state.fallbackTipEl = tip;
    state.fallbackTipTimer = setTimeout(removeFallbackTip, FALLBACK_TIP_DURATION);
  }

  /**
   * 移除兜底提示（关闭按钮 / 自动超时 / pageType 切换均会调用）
   */
  function removeFallbackTip() {
    if (state.fallbackTipTimer) {
      clearTimeout(state.fallbackTipTimer);
      state.fallbackTipTimer = null;
    }
    if (state.fallbackTipEl && state.fallbackTipEl.parentNode) {
      state.fallbackTipEl.parentNode.removeChild(state.fallbackTipEl);
    }
    state.fallbackTipEl = null;
  }

  /**
   * 节流版的 scanAndInject：避免 MutationObserver burst 期间频繁扫描
   */
  function throttledScan() {
    if (isContextInvalid) return;
    if (state.pendingScanTimer) return;
    const now = Date.now();
    const elapsed = now - state.lastScanAt;
    const delay = Math.max(0, SCAN_THROTTLE_MS - elapsed);
    state.pendingScanTimer = setTimeout(() => {
      state.pendingScanTimer = null;
      state.lastScanAt = Date.now();
      if (isContextInvalid) return;
      scanAndInject();
    }, delay);
  }

  // ============================================================
  // 监听 SPA 路由变化（fallback）+ DOM 变化
  // ============================================================

  /**
   * 监听主内容和笔记弹层；只观察外围容器的直接子节点以发现 SPA 根节点替换。
   * 不扫描或监听 body 的整个子树。
   */
  function refreshObserverRoots() {
    if (!state.observer) return;
    const roots = [
      [document.body, false],
      [document.querySelector('#app'), false],
      [document.querySelector('#global'), false],
      [document.querySelector('.main-container'), false],
      [document.querySelector('.main-content'), true],
      [document.querySelector('#noteContainer'), true],
    ].filter(([node]) => node);
    if (roots.length === state.observedRoots.length && roots.every(
      ([node, subtree], index) => state.observedRoots[index][0] === node && state.observedRoots[index][1] === subtree,
    )) return;
    state.observer.disconnect();
    for (const [node, subtree] of roots) {
      state.observer.observe(node, { childList: true, subtree });
    }
    state.observedRoots = roots;
  }

  function stopObservation() {
    if (state.observer) state.observer.disconnect();
    if (state.urlPollTimer) clearInterval(state.urlPollTimer);
    if (state.pendingScanTimer) clearTimeout(state.pendingScanTimer);
    state.observer = null;
    state.urlPollTimer = null;
    state.pendingScanTimer = null;
    state.observedRoots = [];
  }

  function startObserver() {
    if (state.observer) return;
    state.observer = new MutationObserver((mutations) => {
      // 扩展重载后旧脚本无须继续观察宿主页面。
      if (isContextInvalid || !chrome.runtime?.id) {
        isContextInvalid = true;
        stopObservation();
        return;
      }
      if (mutations.some(m => m.type === 'childList')) {
        refreshObserverRoots();
        throttledScan();
      }
    });
    refreshObserverRoots();
  }

  /** URL 轮询为 SPA 页面切换和根节点替换提供兜底。 */
  function startUrlPolling() {
    state.urlPollTimer = setInterval(() => {
      if (isContextInvalid || !chrome.runtime?.id) {
        isContextInvalid = true;
        stopObservation();
        return;
      }
      if (location.href !== state.lastUrl) {
        state.lastUrl = location.href;
        state.consecutiveFailedScans = 0;
        state.fallbackTipShown = false;
        removeFallbackTip();
        removeAllInjected();
        refreshObserverRoots();
        throttledScan();
      }
    }, URL_POLL_MS);
  }

  // ============================================================
  // 消息监听
  // ============================================================

  /**
   * 监听 background 广播
   *   - PAGE_TYPE_CHANGED → 切换注入策略（先清空旧按钮，再按新 pageType 扫描）
   *   - MID_STATION_UPDATE → 当前无直接影响（按钮态由本地反馈控制），保留口子，未来用
   */
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'PAGE_TYPE_CHANGED') {
      const changed = msg.pageType !== state.pageType;
      state.pageType = msg.pageType || 'unsupported';
      if (changed) {
        // 切页 → 复位失败计数与兜底提示状态（新页面可以重新提示一次）
        state.consecutiveFailedScans = 0;
        state.fallbackTipShown = false;
        removeFallbackTip();
        removeAllInjected();
        throttledScan();
      }
    }
  });

  // ============================================================
  // 初始化
  // ============================================================

  /**
   * 启动流程：拉一次当前页面类型 → 启动 observer + url polling → 触发首扫
   */
  function bootstrap() {
    safeSendMessage({ type: 'GET_PAGE_TYPE' }, (res) => {
      if (isContextInvalid) return;
      if (chrome.runtime.lastError) {
        // service worker 还没起来，重试一次
        setTimeout(bootstrap, 500);
        return;
      }
      state.pageType = (res && res.pageType) || 'unsupported';
      startObserver();
      startUrlPolling();
      throttledScan();
    });
  }

  // body 可能还没就绪（document_idle 一般已就绪，兜底处理）
  if (document.body) {
    bootstrap();
  } else {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  }
})();
