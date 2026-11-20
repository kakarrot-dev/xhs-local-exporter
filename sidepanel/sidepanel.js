/**
 * Sidepanel UI Controller (中转站重构 demo)
 * 职责：渲染 6 区结构（产品栏 / 状态条 / 控制台 / 列表工具栏 / 中转站列表 / 底部CTA）
 *       管理 ExportModal / ConfirmModal 弹层
 *       通过 chrome.runtime 消息层与 background/service-worker 通信
 *       控制台子组件本轮仅 UI 切换，不驱动真实采集行为（spec D2/D6 约束）
 * 运行环境：Side Panel 页面（sidepanel.html）
 * 上游：service-worker.js（通过 Port 接收 MID_STATION_UPDATE / PAGE_TYPE_CHANGED）
 *       通过 sendMessage 请求 GET_MID_STATION / GET_PAGE_TYPE / DELETE_MID_STATION_ITEM 等
 * 下游：save-manager.js（调用 SaveManager.exportFromMidStation 执行导出 / 单笔记媒体下载）
 *
 * 状态封装：所有可变状态在 IIFE 闭包内的 state 对象，禁全局变量。
 */

(function () {
  'use strict';

  // ==================== 常量 ====================

  /** Banner 自动消失时长（毫秒） */
  const BANNER_DURATION = 3000;

  /** 带「撤销」/「在下载夹查看」按钮的 Banner 自动消失时长（毫秒） */
  const ACTION_BANNER_DURATION = 6000;

  /** Port 重连延迟（毫秒） */
  const PORT_RECONNECT_DELAY = 1000;

  /** 中转站容量软警示阈值（与 background/mid-station.js 保持一致） */
  const CAPACITY_WARNING_THRESHOLD = 200;

  /** 列表 title 显示最大字符数 */
  const TITLE_MAX_LENGTH = 60;

  /** 三个独立场景的采集数量默认值 */
  const DEFAULT_COMMENT_COUNT = 50;
  const DEFAULT_FEED_COUNT = 20;
  const DEFAULT_CREATOR_COUNT = 20;
  /** 控制台 · 采集数量硬上限（input 校验防 NaN/Infinity 进入循环估算） */
  const COLLECT_COUNT_HARD_MAX = 9999;
  /** 评论数量软上限（超过提示分批） */
  const COMMENT_COUNT_SOFT_MAX = 5000;
  /** 本页笔记建议软上限（超过提示风控风险） */
  const PAGE_NOTES_SOFT_MAX = 50;
  /** 三个 storage key —— 按场景分别管理，inline-buttons / floatball 按 target 读取对应值 */
  const COUNT_COMMENTS_KEY = 'xhs_count_comments';
  const COUNT_FEED_KEY = 'xhs_count_feed';
  const COUNT_CREATOR_KEY = 'xhs_count_creator';
  /** 旧版本 storage key（用于一次性迁移）—— 历史上经过两次合并 */
  const LEGACY_COMMENT_COUNT_KEY = 'xhs_comment_count';
  const LEGACY_PAGE_NOTES_COUNT_KEY = 'xhs_page_notes_count';
  const LEGACY_COLLECT_COUNT_KEY = 'xhs_collect_count';

  /** 间隔档位三档阈值（spec D4） */
  const INTERVAL_TIER_BREAK_LOW = 20;
  const INTERVAL_TIER_BREAK_MID = 50;
  /** 三档对应的"秒/条"估算（用于预估时长） */
  const INTERVAL_SEC_LOW = 3;
  const INTERVAL_SEC_MID = 6.5;
  const INTERVAL_SEC_HIGH = 22.5;

  /** 分组渲染顺序：固定，可预测 */
  const TYPE_ORDER = ['note', 'creator', 'keyword'];

  /** 分组组头显示名 */
  const TYPE_LABEL = {
    note: '笔记',
    creator: '博主',
    keyword: '下拉词',
  };

  /** 分组折叠态持久化 key（chrome.storage.local） */
  const GROUP_COLLAPSED_STORAGE_KEY = 'xhs_sidepanel_group_collapsed';

  /** 导出格式选项配置（与 save-manager.js 对应） */
  const EXPORT_FORMAT_OPTIONS = [
    { value: 'zip', name: 'ZIP', desc: 'JSON + Markdown + 媒体链接' },
    { value: 'json', name: 'JSON', desc: '纯结构化数据' },
    { value: 'md', name: 'Markdown', desc: '可读性最佳' },
    { value: 'txt', name: 'TXT', desc: '纯文本，最轻' },
  ];

  // ==================== 状态 ====================

  /**
   * 应用闭包状态
   * @typedef {Object} SidepanelState
   * @property {{type: string, context: Object, tabId: number|null}} currentPage - 当前活动 tab 的页面类型
   * @property {{items: Array, selectedIds: Set<string>, groupCollapsed: {note: boolean, creator: boolean, keyword: boolean}}} midStation - 中转站数据 / 选中集合 / 三组折叠态
   * @property {{type: 'none'|'export'|'confirm', payload: any}} modal - 当前打开的 modal
   * @property {{commentCount: number, feedCount: number, creatorCount: number, commentCollecting: boolean, creatorCollecting: boolean, creatorWithDetail: boolean, creatorDetailScrolled: number, creatorDetailTotal: number}} consoleState - 控制台子组件状态（三个数量按场景独立，统一在设置 modal 中配置）
   */
  const state = {
    currentPage: { type: 'unsupported', context: {}, tabId: null },
    midStation: {
      items: [],
      selectedIds: new Set(),
      // 三组折叠态；首次全 false = 全展开；启动时从 chrome.storage.local 覆盖
      groupCollapsed: { note: false, creator: false, keyword: false },
    },
    modal: { type: 'none', payload: null },
    // 采集来自任意页面入口；按来源标签页记录，避免切换页面后停止错误的任务。
    collectionProgress: new Map(),
    consoleState: {
      // 三个场景独立的采集数量，统一在 ⚙ 设置 modal 中配置；跨入口通过三个 storage key 同步
      commentCount: DEFAULT_COMMENT_COUNT,
      feedCount: DEFAULT_FEED_COUNT,
      creatorCount: DEFAULT_CREATOR_COUNT,
      commentCollecting: false,
      creatorCollecting: false,
      // 博主笔记"完整内容"模式：列表滚完后逐个进详情拿正文 + 配图
      creatorWithDetail: false,
      // 详情阶段进度（列表阶段用 creatorScrolled 字段）
      creatorDetailScrolled: 0,
      creatorDetailTotal: 0,
    },
  };

  /** @type {chrome.runtime.Port|null} 与 service-worker 的长连接 */
  let port = null;

  /** banner 自动消失定时器 */
  let bannerTimer = null;

  /** 防止较早的活动标签页查询晚到后覆盖新状态。 */
  let pageRequestVersion = 0;

  // ==================== DOM 引用 ====================

  /** 缓存常用 DOM 节点引用，避免重复查询 */
  const dom = {
    productBar: null,
    statusBar: null,
    consoleArea: null,
    listToolbar: null,
    listTopActions: null,
    listArea: null,
    bottomCta: null,
    topBanner: null,
    exportModal: null,
    confirmModal: null,
    settingsModal: null,
  };

  // ==================== 工具函数 ====================

  /**
   * 清空 DOM 节点子元素
   * @param {HTMLElement} node
   */
  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // 对话框打开时接管焦点，关闭后返回原入口。
  function showModal(modal, focusTarget) {
    modal.returnFocus = document.activeElement;
    modal.hidden = false;
    modal.querySelector(focusTarget)?.focus();
  }

  function hideModal(modal) {
    modal.hidden = true;
    if (modal.returnFocus?.isConnected) modal.returnFocus.focus();
    modal.returnFocus = null;
  }

  function bindModalKeyboard(modal, cancelSelector) {
    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        modal.querySelector(cancelSelector).click();
      } else if (event.key === 'Tab') {
        const focusable = Array.from(modal.querySelectorAll('button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });
  }

  /**
   * 创建一个带文本的元素
   * @param {string} tag - HTML 标签名
   * @param {string} [className]
   * @param {string} [text] - innerText（安全方式，不解析 HTML）
   * @returns {HTMLElement}
   */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /**
   * 格式化时间戳为 HH:mm
   * @param {number} ts - ms 时间戳
   * @returns {string}
   */
  function formatTimeHm(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  /**
   * 字符串截断
   * @param {string} str
   * @param {number} max
   * @returns {string}
   */
  function truncate(str, max) {
    if (!str) return '';
    return str.length > max ? str.slice(0, max - 1) + '…' : str;
  }

  /**
   * 显示顶部 banner，自动消失
   * 同一时间只允许一个 banner，新的会覆盖旧的
   * @param {'error'|'success'|'info'} kind - banner 颜色样式
   * @param {string} message - 文案
   * @param {{ actionLabel?: string, onAction?: () => void, duration?: number }} [opts] - 可选行为按钮
   */
  function showBanner(kind, message, opts) {
    if (!dom.topBanner) return;
    const banner = dom.topBanner;
    banner.className = `top-banner ${kind}`;
    clearNode(banner);

    // aria-live=polite 让屏读用户感知动态消息
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const textEl = document.createElement('span');
    textEl.className = 'top-banner-text';
    textEl.textContent = message;
    banner.appendChild(textEl);

    if (opts && opts.actionLabel && typeof opts.onAction === 'function') {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'top-banner-action';
      actionBtn.textContent = opts.actionLabel;
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        // 触发后立即隐藏，避免重复点击
        clearTimeout(bannerTimer);
        banner.hidden = true;
        try { opts.onAction(); } catch (err) {
          console.warn('[XHS Helper] banner action 抛错:', err.message);
        }
      });
      banner.appendChild(actionBtn);
    }

    banner.hidden = false;
    clearTimeout(bannerTimer);
    const duration = (opts && opts.duration) || BANNER_DURATION;
    bannerTimer = setTimeout(() => { banner.hidden = true; }, duration);
  }

  /**
   * 显示带「撤销」按钮的成功 banner
   * 用于删除 / 清空类破坏性操作，给用户 ACTION_BANNER_DURATION 毫秒反悔窗口
   * @param {string} message - 主文案，如 "已删除 1 条"
   * @param {Array<Object>} snapshotItems - 被删除条目的副本，用于 RESTORE_MID_STATION_ITEMS
   */
  function showUndoBanner(message, snapshotItems) {
    showBanner('success', message, {
      actionLabel: '撤销',
      duration: ACTION_BANNER_DURATION,
      onAction: async () => {
        if (!Array.isArray(snapshotItems) || snapshotItems.length === 0) return;
        const resp = await sendMessage({
          type: 'RESTORE_MID_STATION_ITEMS',
          items: snapshotItems,
        });
        if (resp?.ok && resp.restored > 0) {
          showBanner('info', `已恢复 ${resp.restored} 条`);
        } else {
          showBanner('error', '撤销失败');
        }
      },
    });
  }

  /**
   * 安全发送 chrome.runtime.sendMessage，失败时返回 null
   * @param {Object} payload
   * @returns {Promise<any>}
   */
  function sendMessage(payload) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            // 通常是 sw 未启动 / port 断开，返回 null 让调用方降级
            console.warn('[XHS Helper] sendMessage 失败:', chrome.runtime.lastError.message);
            resolve(null);
            return;
          }
          resolve(resp);
        });
      } catch (e) {
        console.warn('[XHS Helper] sendMessage 异常:', e.message);
        resolve(null);
      }
    });
  }

  /**
   * 计算间隔档位文案（spec D4）
   * @param {number} count - 采集数量
   * @returns {string} 档位文案
   */
  function computeIntervalTier(count) {
    const n = Number(count) || 0;
    if (n <= INTERVAL_TIER_BREAK_LOW) return '3s（按 G4）';
    if (n <= INTERVAL_TIER_BREAK_MID) return '5-8s 随机（按 G4）';
    return '15-30s 随机（按 G4）';
  }

  /**
   * 估算采集预计时长文案
   * @param {number} count - 采集数量
   * @returns {string}
   */
  function computeEstimateText(count) {
    const n = Number(count) || 0;
    if (n <= 0) return '';
    let avgSec;
    if (n <= INTERVAL_TIER_BREAK_LOW) avgSec = INTERVAL_SEC_LOW;
    else if (n <= INTERVAL_TIER_BREAK_MID) avgSec = INTERVAL_SEC_MID;
    else avgSec = INTERVAL_SEC_HIGH;
    const totalSec = n * avgSec;
    const minutes = Math.round(totalSec / 60);
    if (minutes < 1) return `约 ${Math.round(totalSec)} 秒`;
    if (minutes < 60) return `约 ${minutes} 分钟`;
    const hours = (minutes / 60).toFixed(1);
    return `约 ${hours} 小时`;
  }

  /**
   * 把数量输入校验为正整数，非法时回退默认值
   * @param {string} raw - 输入字符串
   * @param {number} fallback - 默认值
   * @returns {number}
   */
  function parseCount(raw, fallback) {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1 || n > COLLECT_COUNT_HARD_MAX) return fallback;
    return n;
  }

  /**
   * 把三个场景的采集数量同步到 chrome.storage.local。inline-buttons / floatball
   * 在 ACTIVE_COLLECT 触发时按 target 读取对应 key
   * @param {{commentCount?: number, feedCount?: number, creatorCount?: number}} partial
   */
  function persistCollectCounts(partial) {
    const map = {};
    if (Number.isFinite(partial.commentCount)) map[COUNT_COMMENTS_KEY] = partial.commentCount;
    if (Number.isFinite(partial.feedCount)) map[COUNT_FEED_KEY] = partial.feedCount;
    if (Number.isFinite(partial.creatorCount)) map[COUNT_CREATOR_KEY] = partial.creatorCount;
    if (Object.keys(map).length === 0) return;
    try {
      chrome.storage.local.set(map);
    } catch (e) { /* 上下文失效时静默 */ }
  }

  // ==================== ⚙ 设置 Modal ====================

  /**
   * 打开设置 modal：把当前 consoleState 的三个数量回填到 input，并触发一次校验同步视觉态
   */
  function openSettingsModal() {
    const cs = state.consoleState;
    const modal = dom.settingsModal;
    if (!modal) return;
    modal.querySelector('#settings-comment-count').value = String(cs.commentCount);
    modal.querySelector('#settings-feed-count').value = String(cs.feedCount);
    modal.querySelector('#settings-creator-count').value = String(cs.creatorCount);
    state.modal = { type: 'settings', payload: null };
    showModal(modal, '#settings-comment-count');
    // 打开时刷新一次校验视觉态（颜色 + helper 文案）
    syncSettingsValidity();
  }

  /**
   * 实时计算 settings input 的校验态
   * 软上限按场景拆分：评论 5000、本页笔记 50（风控敏感）、博主笔记 100（详情阶段慢）
   * @param {string} raw - input 值
   * @param {'comment'|'feed'|'creator'} scope - 场景
   * @returns {{kind: 'ok'|'soft'|'invalid', hint: string}}
   */
  function validateCountInputValue(raw, scope) {
    const t = String(raw || '').trim();
    if (t === '') return { kind: 'invalid', hint: '请输入采集数量' };
    if (!/^\d+$/.test(t)) return { kind: 'invalid', hint: '只允许填入正整数' };
    const n = parseInt(t, 10);
    if (n < 1) return { kind: 'invalid', hint: '数量需 ≥ 1' };
    if (n > COLLECT_COUNT_HARD_MAX) return { kind: 'invalid', hint: `已超上限 ${COLLECT_COUNT_HARD_MAX}` };
    if (scope === 'comment' && n > COMMENT_COUNT_SOFT_MAX) {
      return { kind: 'soft', hint: `${n} 条偏多，建议分批采集（预估 ${computeEstimateText(n)}）` };
    }
    if (scope === 'feed' && n > PAGE_NOTES_SOFT_MAX) {
      return { kind: 'soft', hint: `${n} 条偏多，本页笔记受风控影响较大，建议 ≤ ${PAGE_NOTES_SOFT_MAX}` };
    }
    if (scope === 'creator' && n > 100) {
      return { kind: 'soft', hint: `${n} 条偏多；博主笔记含内容采集需逐篇打开，预估 ${computeEstimateText(n)}` };
    }
    if (scope === 'creator') return { kind: 'ok', hint: `博主笔记含内容采集预估 ${computeEstimateText(n)}` };
    return { kind: 'ok', hint: `预估 ${computeEstimateText(n)} · 间隔档位 ${computeIntervalTier(n)}` };
  }

  /**
   * 同步所有 settings input 的视觉态与 helper text
   * 输入框 add/remove `.input-mini--soft / --invalid` 类；helper 元素 add/remove 颜色类
   */
  function syncSettingsValidity() {
    const modal = dom.settingsModal;
    if (!modal) return;
    const scopes = [
      { inputId: 'settings-comment-count', helperId: 'settings-comment-hint', scope: 'comment' },
      { inputId: 'settings-feed-count', helperId: 'settings-feed-hint', scope: 'feed' },
      { inputId: 'settings-creator-count', helperId: 'settings-creator-hint', scope: 'creator' },
    ];
    for (const { inputId, helperId, scope } of scopes) {
      const input = modal.querySelector('#' + inputId);
      const helper = modal.querySelector('#' + helperId);
      if (!input || !helper) continue;
      const v = validateCountInputValue(input.value, scope);
      input.classList.remove('input-mini--soft', 'input-mini--invalid');
      helper.classList.remove('settings-row-hint--soft', 'settings-row-hint--invalid');
      if (v.kind === 'invalid') {
        input.classList.add('input-mini--invalid');
        helper.classList.add('settings-row-hint--invalid');
        helper.textContent = '✕ ' + v.hint;
      } else if (v.kind === 'soft') {
        input.classList.add('input-mini--soft');
        helper.classList.add('settings-row-hint--soft');
        helper.textContent = '⚠ ' + v.hint;
      } else {
        helper.textContent = v.hint;
      }
    }
  }

  /**
   * 关闭设置 modal（取消按钮 / 保存后调）
   */
  function closeSettingsModal() {
    state.modal = { type: 'none', payload: null };
    if (dom.settingsModal) hideModal(dom.settingsModal);
  }

  /**
   * 点击 [保存]：校验三个 input → 更新 state + 写 storage → 关闭 modal
   */
  function onSettingsConfirm() {
    const modal = dom.settingsModal;
    if (!modal) return;
    const cs = state.consoleState;
    cs.commentCount = parseCount(modal.querySelector('#settings-comment-count').value, DEFAULT_COMMENT_COUNT);
    cs.feedCount = parseCount(modal.querySelector('#settings-feed-count').value, DEFAULT_FEED_COUNT);
    cs.creatorCount = parseCount(modal.querySelector('#settings-creator-count').value, DEFAULT_CREATOR_COUNT);
    persistCollectCounts({
      commentCount: cs.commentCount,
      feedCount: cs.feedCount,
      creatorCount: cs.creatorCount,
    });
    if (cs.commentCount > COMMENT_COUNT_SOFT_MAX) {
      showBanner('info', `评论 ${cs.commentCount} 条较多，建议分批采集`);
    } else {
      showBanner('success', '采集数量已保存');
    }
    closeSettingsModal();
  }

  // ==================== ① 产品栏 ====================

  /**
   * 渲染本地产品栏与设置入口
   */
  function renderProductBar() {
    const node = dom.productBar;
    clearNode(node);
    const identity = el('div', 'product-identity');
    const mark = document.createElement('img');
    mark.className = 'product-mark';
    mark.src = '../icons/icon48.png';
    mark.alt = '';
    mark.width = 32;
    mark.height = 32;
    identity.appendChild(mark);
    const copy = el('div', 'product-copy');
    copy.appendChild(el('strong', null, 'XHS Helper'));
    copy.appendChild(el('span', null, '仅在本地暂存与导出'));
    identity.appendChild(copy);
    const settings = el('button', 'settings-button', '设置');
    settings.type = 'button';
    settings.title = '设置采集数量';
    settings.addEventListener('click', onClickSettings);
    node.appendChild(identity);
    node.appendChild(settings);
  }

  /**
   * 顶部 ⚙ 设置按钮点击：打开采集数量配置 modal
   */
  function onClickSettings() {
    openSettingsModal();
  }

  // ==================== ② 状态条 ====================

  /**
   * 各页面类型的状态条配置
   * @returns {Object} 配置表
   */
  function getStatusBarConfig() {
    const ctx = state.currentPage.context || {};
    const kw = ctx.searchKeyword || '';
    // userId 是平台内部标识，不应作为用户可读名称展示。
    // 昵称尚未从 userProfile 数据返回时保留通用的「博主主页」文案。
    const nickname = typeof ctx.creatorNickname === 'string'
      ? ctx.creatorNickname.trim()
      : '';
    return {
      // empty-page / search-page：采集入口下沉到列表底部「采集本页笔记」（含数量输入），
      // 状态条只显示页面标签，避免与底部按钮重复 → 用户反馈两个按钮交互混乱
      'empty-page': {
        label: '📍 发现 · 可采本页笔记',
        actions: [],
      },
      'search-page': {
        label: kw ? `📍 搜索"${kw}" · 可采笔记 + 下拉词` : '📍 搜索 · 可采笔记 + 下拉词',
        actions: [],
      },
      'note-detail': {
        // 2026-05-12 用户强约束：sidepanel 不再出现任何采集按钮，统一走页面内嵌按钮触发
        label: '📍 帖子详情 · 可采笔记 + 评论 + 图片',
        actions: [],
      },
      'profile': {
        label: nickname ? `📍 @${nickname} · 可采资料 + 笔记 + 本页帖子` : '📍 博主主页 · 可采资料 + 笔记 + 本页帖子',
        actions: [],
      },
      'unsupported': {
        label: '📍 当前页面不支持采集',
        actions: [],
        unsupported: true,
      },
    };
  }

  /**
   * 渲染状态条（5 种页面文案 + 主动按钮）
   * 数据源：state.currentPage（来自 GET_PAGE_TYPE / PAGE_TYPE_CHANGED）
   */
  function renderStatusBar() {
    const node = dom.statusBar;
    clearNode(node);
    const cfg = getStatusBarConfig()[state.currentPage.type] || getStatusBarConfig().unsupported;
    node.classList.toggle('unsupported', !!cfg.unsupported);

    const label = el('div', 'label', cfg.label);
    node.appendChild(label);

    if (cfg.unsupported) {
      const hint = el('div', 'help-text-inline');
      hint.appendChild(document.createTextNode('前往 '));
      const link = el('button', 'inline-link', '小红书发现页');
      link.type = 'button';
      link.addEventListener('click', () => {
        chrome.tabs.create({ url: 'https://www.xiaohongshu.com/explore' });
      });
      hint.appendChild(link);
      node.appendChild(hint);
      return;
    }

    if (cfg.actions.length > 0) {
      const actions = el('div', 'actions');
      cfg.actions.forEach(act => {
        const btn = el('button', 'btn-pill', act.text);
        btn.type = 'button';
        btn.addEventListener('click', () => triggerActiveCollect(act.target));
        actions.appendChild(btn);
      });
      node.appendChild(actions);
    }
  }

  /**
   * 触发主动采集（D9 主动入口）
   * 把请求转给 service-worker，由 sw 决定具体行为
   * 注：D2/D6 约束下，note/comment/creator 类只是给 content 发个事件，本轮不驱动真实自动化
   * @param {string} target - 采集目标
   */
  async function triggerActiveCollect(target) {
    const tabId = state.currentPage.tabId;
    const options = {};
    // page-notes 场景：先向当前 tab 探测 XHS 选中的排序筛选项 + 当前 DOM 可见笔记 ID 列表，
    // 同时把用户输入的采集数量带上（不设硬上限，只在 UI 文案里提示风控风险）
    if (target === 'page-notes') {
      options.count = state.consoleState.feedCount;
      if (tabId) {
        try {
          const sortResp = await new Promise((resolve) => {
            chrome.tabs.sendMessage(tabId, { type: 'GET_PAGE_SORT' }, (r) => {
              void chrome.runtime.lastError;
              resolve(r);
            });
          });
          if (sortResp?.sortBy) options.sortBy = sortResp.sortBy;
          if (Array.isArray(sortResp?.visibleNoteIds)) options.visibleNoteIds = sortResp.visibleNoteIds;
          if (Array.isArray(sortResp?.visibleNoteCards)) options.visibleNoteCards = sortResp.visibleNoteCards;
        } catch (e) { /* content 未注入 / 跨域忽略，SW 端会回落到 general + 全量 */ }
      }
    }
    const resp = await sendMessage({ type: 'ACTIVE_COLLECT', target, tabId, options });
    if (resp?.ok) {
      if (target === 'keyword') {
        if (resp.added > 0) {
          showBanner('success', `已采下拉词 ${resp.added} 个`);
        } else {
          showBanner('info', '当前页暂无下拉词候选，请先在搜索框输入');
        }
      }
    } else {
      showBanner('error', resp?.error || '采集请求失败，请稍后重试');
    }
  }

  // ==================== ③ 控制台区 ====================

  /** 正在采集时保留进度与停止入口，即使博主详情弹窗改变了页面类型。 */
  function renderConsoleArea() {
    const node = dom.consoleArea;
    const oldStopButton = node.querySelector?.('button');
    const restoreFocus = !!oldStopButton && document.activeElement === oldStopButton;
    clearNode(node);
    const tabId = state.currentPage.tabId;
    const progress = state.collectionProgress.get(tabId);
    if (!progress) {
      node.classList.add('hidden');
      return;
    }
    node.classList.remove('hidden');
    const panel = el('div', 'console');
    const title = el('h4', null, progress.target === 'creator-notes' ? '博主笔记采集' : '正在采集');
    const row = el('div', 'console-row');
    const label = el('span', 'collection-progress-label', progress.stopping ? '正在停止…' : progress.label);
    label.setAttribute('role', 'status');
    const stop = el('button', 'btn-secondary-mini', progress.stopping ? '正在停止' : '停止采集');
    stop.type = 'button';
    stop.disabled = !!progress.stopping;
    stop.addEventListener('click', async () => {
      if (state.collectionProgress.get(tabId) !== progress || progress.stopping) return;
      progress.stopping = true;
      renderConsoleArea();
      const resp = await sendMessage({ type: 'STOP_COLLECT', tabId });
      if (state.collectionProgress.get(tabId) !== progress) return;
      if (!resp?.ok) {
        progress.stopping = false;
        renderConsoleArea();
        showBanner('error', '无法停止采集，请刷新页面后重试');
      }
    });
    row.appendChild(label);
    row.appendChild(stop);
    panel.appendChild(title);
    panel.appendChild(row);
    node.appendChild(panel);
    if (restoreFocus && !stop.disabled) stop.focus();
  }

  /**
   * 评论 console —— 已被 ⚙ 设置 modal 取代，保留空函数避免误调用时报错
   * @param {HTMLElement} _container
   */
  function renderCommentConsole(_container) { /* no-op */ }

  /**
   * 拼接博主笔记采集中按钮文案：
   * 无 withDetail → 「采集中（已滚 N 次）…」
   * withDetail 且仍在列表阶段 → 「列表阶段 N 次…」
   * withDetail 且进入详情阶段 → 「详情阶段 X/Y 篇…」
   * @param {Object} cs - consoleState
   * @returns {string}
   */
  function formatCreatorProgressLabel(cs) {
    if (cs.creatorWithDetail && cs.creatorDetailTotal > 0) {
      return `详情阶段 ${cs.creatorDetailScrolled}/${cs.creatorDetailTotal}…`;
    }
    if (cs.creatorWithDetail) {
      return `列表阶段（已滚 ${cs.creatorScrolled || 0} 次）…`;
    }
    return `采集中（已滚 ${cs.creatorScrolled || 0} 次）…`;
  }

  /**
   * 博主笔记 console —— 已被 ⚙ 设置 modal 取代，保留空函数避免误调用时报错
   * @param {HTMLElement} _container
   */
  function renderCreatorConsole(_container) { /* no-op */ }

  /**
   * 构造一行 checkbox（复用工具函数）
   * @param {string} label
   * @param {boolean} checked
   * @param {(checked: boolean) => void} onChange
   * @returns {HTMLElement}
   */
  function makeCheckboxRow(label, checked, onChange) {
    const row = el('div', 'console-row');
    const lbl = el('label', null);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => onChange(cb.checked));
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode(' ' + label));
    row.appendChild(lbl);
    return row;
  }

  // ==================== ④ 列表工具栏 ====================

  /**
   * 渲染列表工具栏（已暂存 N 条 + 全选 + 清空）
   */
  function renderListToolbar() {
    const node = dom.listToolbar;
    clearNode(node);
    const items = state.midStation.items;

    const summary = el('span', null, `已暂存 ${items.length} 条`);
    node.appendChild(summary);

    const actions = el('div', 'list-actions');
    const allIds = items.map(it => it.id);
    const allSelected = allIds.length > 0 && allIds.every(id => state.midStation.selectedIds.has(id));

    const selectAll = el('button', 'list-action', allSelected ? '取消全选' : '全选');
    selectAll.type = 'button';
    selectAll.disabled = allIds.length === 0;
    selectAll.addEventListener('click', () => {
      if (allIds.length === 0) return;
      if (allSelected) state.midStation.selectedIds.clear();
      else allIds.forEach(id => state.midStation.selectedIds.add(id));
      renderListToolbar();
      renderMidStationList();
      renderBottomCTA();
      dom.listToolbar.querySelector('.list-action')?.focus();
    });
    actions.appendChild(selectAll);

    const clearAll = el('button', 'list-action', '清空');
    clearAll.type = 'button';
    clearAll.disabled = items.length === 0;
    clearAll.addEventListener('click', () => onClearAll(items.length));
    actions.appendChild(clearAll);
    node.appendChild(actions);
  }

  /**
   * 「清空」点击：二次确认后 CLEAR_MID_STATION
   * 保留被清空 items 的本地副本，提供「撤销」入口
   * @param {number} count
   */
  async function onClearAll(count) {
    if (count === 0) return;
    const confirmed = await openConfirmModal({
      title: '清空中转站',
      desc: `将清空 ${count} 条暂存数据。删除后可在 ${ACTION_BANNER_DURATION / 1000} 秒内撤销。`,
      confirmText: '清空',
    });
    if (!confirmed) return;
    // 快照在前，远端清空在后，保证撤销可用
    const snapshot = state.midStation.items.slice();
    const resp = await sendMessage({ type: 'CLEAR_MID_STATION' });
    if (resp?.ok) {
      state.midStation.selectedIds.clear();
      showUndoBanner(`已清空 ${snapshot.length} 条`, snapshot);
    } else {
      showBanner('error', '清空失败');
    }
  }

  // ==================== ⑤ 中转站列表 ====================

  /**
   * 渲染中转站列表
   * 结构：容量警示（≥200）→ 空态（0 条）→ 按 TYPE_ORDER 遍历 3 组，空组完全跳过
   */
  function renderMidStationList() {
    const node = dom.listArea;
    clearNode(node);
    const items = state.midStation.items;

    // 容量警示条（≥ 200）
    if (items.length >= CAPACITY_WARNING_THRESHOLD) {
      node.appendChild(buildCapacityWarning(items.length));
    }

    if (items.length === 0) {
      node.appendChild(buildEmptyState());
      return;
    }

    // 按固定顺序遍历 3 类型，空组完全不渲染
    TYPE_ORDER.forEach(type => {
      const groupItems = items.filter(it => it.type === type);
      if (groupItems.length === 0) return;
      node.appendChild(buildListGroup(type, groupItems));
    });
  }

  /**
   * 构造单个分组容器（组头 + 组内条目）
   * @param {string} type - 'note' | 'creator' | 'keyword'
   * @param {Array} groupItems - 已按 type 过滤的本组条目
   * @returns {HTMLElement}
   */
  function buildListGroup(type, groupItems) {
    const collapsed = !!state.midStation.groupCollapsed[type];
    const group = el('div', `list-group${collapsed ? ' list-group--collapsed' : ''}`);
    group.dataset.groupType = type;
    group.appendChild(renderGroupHeader(type, groupItems));
    const body = el('div', 'list-group-body');
    if (!collapsed) {
      groupItems.forEach(it => body.appendChild(buildListItem(it)));
    }
    group.appendChild(body);
    return group;
  }

  /**
   * 渲染分组组头：折叠箭头 + 本组全选 checkbox（三态）+ 名称(计数)
   * 交互（事件在 Task 2/3 接入）：
   *   - 点头部其他位置：折叠/展开
   *   - 点 checkbox：仅切换本组全选，阻止冒泡到头部
   * @param {string} type
   * @param {Array} groupItems
   * @returns {HTMLElement}
   */
  function renderGroupHeader(type, groupItems) {
    const header = el('div', 'list-group-header');
    const toggle = el('button', 'list-group-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-label', `${state.midStation.groupCollapsed[type] ? '展开' : '折叠'}${TYPE_LABEL[type]}`);
    toggle.setAttribute('aria-expanded', String(!state.midStation.groupCollapsed[type]));
    toggle.appendChild(el('span', 'list-group-arrow', '▼'));
    toggle.appendChild(el('span', 'list-group-name', TYPE_LABEL[type]));
    toggle.appendChild(el('span', 'list-group-count', `(${groupItems.length})`));
    toggle.addEventListener('click', () => {
      toggleGroupCollapse(type);
      dom.listArea.querySelector(`[data-group-type="${type}"] .list-group-toggle`)?.focus();
    });

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'list-group-checkbox';
    checkbox.setAttribute('aria-label', `本组全选 (${TYPE_LABEL[type]})`);
    // 三态：0 选 → ☐ / 部分选 → indeterminate / 全选 → ☑
    const selectedInGroup = groupItems.filter(it => state.midStation.selectedIds.has(it.id)).length;
    if (selectedInGroup === 0) {
      checkbox.checked = false;
      checkbox.indeterminate = false;
    } else if (selectedInGroup === groupItems.length) {
      checkbox.checked = true;
      checkbox.indeterminate = false;
    } else {
      checkbox.checked = false;
      checkbox.indeterminate = true;
    }
    checkbox.addEventListener('click', (ev) => ev.stopPropagation());
    checkbox.addEventListener('change', () => onToggleGroupSelect(type, groupItems));
    header.appendChild(checkbox);
    header.appendChild(toggle);

    return header;
  }

  /**
   * 切换某组折叠态，立即重渲中转站列表，并异步持久化到 chrome.storage.local
   * 持久化失败不阻塞 UI：内存态先翻转 → 同步重渲 → fire-and-forget 写入
   * @param {string} type - 'note' | 'creator' | 'keyword'
   */
  function toggleGroupCollapse(type) {
    state.midStation.groupCollapsed[type] = !state.midStation.groupCollapsed[type];
    chrome.storage.local.set({
      [GROUP_COLLAPSED_STORAGE_KEY]: state.midStation.groupCollapsed,
    }, () => {
      if (chrome.runtime.lastError) {
        console.warn('[XHS Helper] 折叠态保存失败:', chrome.runtime.lastError.message);
      }
    });
    renderMidStationList();
  }

  /**
   * 切换本组全选 ↔ 本组全清
   * 规则：本组当前全部选中 → 全清；否则 → 全选（覆盖"部分选"状态）
   * @param {string} type - 'note' | 'creator' | 'keyword'
   * @param {Array} groupItems - 本组条目（已按 type 过滤）
   */
  function onToggleGroupSelect(type, groupItems) {
    const ids = groupItems.map(it => it.id);
    const allSelected = ids.length > 0 && ids.every(id => state.midStation.selectedIds.has(id));
    if (allSelected) {
      ids.forEach(id => state.midStation.selectedIds.delete(id));
    } else {
      ids.forEach(id => state.midStation.selectedIds.add(id));
    }
    renderListToolbar();
    renderMidStationList();
    renderBottomCTA();
    dom.listArea.querySelector(`[data-group-type="${type}"] .list-group-checkbox`)?.focus();
  }

  /**
   * 容量警示条 DOM
   * 同时提供「立即导出」+「一键清空」两个出路，避免用户看到警告但不知如何处理
   * @param {number} count
   * @returns {HTMLElement}
   */
  function buildCapacityWarning(count) {
    const row = el('div', 'list-warning');
    row.appendChild(el('span', 'list-warning-text', `数据较多 (${count} 条)，建议导出或清理`));
    const actions = el('div', 'list-warning-actions');
    const exportBtn = el('button', 'list-warning-btn list-warning-btn--primary', '立即导出');
    exportBtn.type = 'button';
    exportBtn.addEventListener('click', () => openExportModal());
    actions.appendChild(exportBtn);
    const clearBtn = el('button', 'list-warning-btn', '一键清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => onClearAll(count));
    actions.appendChild(clearBtn);
    row.appendChild(actions);
    return row;
  }

  /**
   * 空态 DOM（评审稿 §13 空状态）
   * 把原本的纯链接升级成主按钮，明确"这是一个动作而非装饰"
   * @returns {HTMLElement}
   */
  function buildEmptyState() {
    const wrap = el('div', 'empty-state');
    wrap.appendChild(el('div', 'emoji', '📭'));
    wrap.appendChild(el('h4', null, '还没采集任何数据'));
    wrap.appendChild(el('p', null, '在小红书页面上浏览，或在悬浮球 / 内联按钮上一键采集'));
    const ctaBtn = el('button', 'empty-state-cta', '打开小红书发现页 →');
    ctaBtn.type = 'button';
    ctaBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://www.xiaohongshu.com/explore' });
    });
    wrap.appendChild(ctaBtn);
    return wrap;
  }

  /**
   * 构造单条列表项
   * 4-5 元素：多选框 · 类型标签 · (page-notes 封面图) · 标题+chip · 删除按钮
   * 单击行任意位置切换选中态；checkbox / 删除按钮自身阻止冒泡避免双触发
   * （时间戳列已撤——用户反馈中转站决策不需要时间，多选框更有价值）
   * @param {Object} item - MidStationItem
   * @returns {HTMLElement}
   */
  function buildListItem(item) {
    const li = el('div', 'list-item');
    li.dataset.id = item.id;
    const selected = state.midStation.selectedIds.has(item.id);
    if (selected) li.classList.add('selected');

    // 多选框：与行点击协同
    //   - 点行任意位置 → li click → onToggleSelect（checkbox 视觉跟着重渲）
    //   - 点 checkbox → 阻止冒泡到 li，避免双触发；change 自身触发 onToggleSelect
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'list-item-checkbox';
    checkbox.checked = selected;
    checkbox.setAttribute('aria-label', '选中此条');
    checkbox.addEventListener('click', (ev) => ev.stopPropagation());
    checkbox.addEventListener('change', () => onToggleSelect(item.id));
    li.appendChild(checkbox);

    // 缩略图统一规则（2026-05-13 调整）：
    //   - note     → raw.cover（圆角方块）：覆盖详情页采集 / 博主笔记列表 / 本页笔记 三个来源
    //   - creator  → raw.avatar（圆形）：博主资料采集
    //   - keyword  → 不展示（纯文本数据）
    //   onerror 时移除节点，留出空位回退到"无图"形态
    let coverUrl = '';
    let coverClass = 'list-cover';
    if (item.type === 'note') {
      coverUrl = item.raw?.cover || '';
    } else if (item.type === 'creator') {
      coverUrl = item.raw?.avatar || '';
      coverClass = 'list-cover list-cover--avatar';
    }
    if (coverUrl) {
      const img = document.createElement('img');
      img.className = coverClass;
      img.src = coverUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => { img.remove(); };
      li.appendChild(img);
    }

    // 标题 + chip 副信息（垂直双行）
    const titleWrap = el('div', 'list-title');
    const fullTitle = item.title || '(无标题)';
    const titleSpan = el('span', 'title-text', truncate(fullTitle, TITLE_MAX_LENGTH));
    // 长标题被截断时挂 title 属性，hover 能看到完整标题
    if (fullTitle.length > 0) titleSpan.title = fullTitle;
    titleWrap.appendChild(titleSpan);
    const summary = buildItemSummary(item);
    if (summary) {
      titleWrap.appendChild(el('span', 'title-chip', summary));
    }
    li.appendChild(titleWrap);

    const delBtn = el('button', 'del-btn', '×');
    delBtn.type = 'button';
    delBtn.title = '删除';
    delBtn.setAttribute('aria-label', '删除此条');
    delBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onDeleteItem(item.id);
    });
    li.appendChild(delBtn);

    li.addEventListener('click', () => onToggleSelect(item.id));
    return li;
  }

  /**
   * page-notes 笔记按当前 XHS 筛选项选择展示哪一项统计数字
   * 与小红书页面 UI 一致：sort=most_collected 卡片只显示 ⭐ 数，sort=most_commented 只显示 💬 数。
   * 即便值为 "0" 也展示出来，反映 API 返回的真实数据（页面就是这么显示的）
   * @param {Object} raw - MidStationItem.raw
   * @returns {string} 形如 "👍 1.2w" / "💬 320" / "⭐ 45"
   */
  function buildSortStatPart(raw) {
    const sortBy = raw.sortBy || 'general';
    const stats = raw.stats || {};
    let icon = '👍';
    let value = stats.liked || raw.likedCount || '0';
    if (sortBy === 'most_commented') {
      icon = '💬';
      value = stats.commented || '0';
    } else if (sortBy === 'most_collected') {
      icon = '⭐';
      value = stats.collected || '0';
    }
    // 优先用 SW 反推 / 卡片直接抓回的展示数字，保证与页面卡片所见完全一致
    if (raw.displayValue) value = raw.displayValue;
    return `${icon} ${value}`;
  }

  /**
   * 从 MidStationItem 提取 chip 副信息文案
   * 笔记 → 图片数 · 视频 · 评论数 · 发布日期 · @作者（page-notes 例外，见函数内分支）
   * 博主 → 粉丝数 · 近期 N 篇 · 性别
   * 下拉词 → N 个词 · 「源词」
   * @param {Object} item - MidStationItem
   * @returns {string} 空字符串表示不显示 chip
   */
  function buildItemSummary(item) {
    if (!item) return '';
    const raw = item.raw || {};
    const parts = [];
    if (item.type === 'note') {
      // page-notes 场景：仅展示作者 + 按 XHS 筛选维度的统计数字（评审稿 §X 调整）
      // - sortBy=general/latest/most_liked → 点赞数
      // - sortBy=most_commented → 评论数
      // - sortBy=most_collected → 收藏数
      if (item.collectedAs === 'page-notes') {
        const author = raw.author?.nickname || raw.authorNickname || '';
        if (author) parts.push(`@${author}`);
        const statPart = buildSortStatPart(raw);
        if (statPart) parts.push(statPart);
        return parts.join(' · ');
      }
      const imgCount = Array.isArray(raw.images) ? raw.images.length : 0;
      if (imgCount > 0) parts.push(`📷 ${imgCount}`);
      if (raw.video || raw.videoUrl) parts.push('🎬');
      const cmtCount = Array.isArray(raw.comments) ? raw.comments.length : 0;
      if (cmtCount > 0) parts.push(`💬 ${cmtCount}`);
      const publishDate = formatDateShort(raw.publishTime);
      if (publishDate) parts.push(publishDate);
      const author = raw.authorNickname || raw.author?.nickname || '';
      if (author) parts.push(`@${author}`);
    } else if (item.type === 'creator') {
      if (item.collectedAs === 'search-creators') parts.push('搜索结果摘要');
      const fans = raw.stats?.fans || raw.fansCount;
      if (fans) parts.push(`粉丝 ${fans}`);
      if (item.collectedAs === 'search-creators' && raw.noteCount) parts.push(`笔记 ${raw.noteCount}`);
      const recentN = Array.isArray(raw.recentTitles) ? raw.recentTitles.length : 0;
      if (recentN > 0) parts.push(`近期 ${recentN} 篇`);
      if (raw.gender) parts.push(raw.gender);
    } else if (item.type === 'keyword') {
      const wordCount = Array.isArray(raw.keywords) ? raw.keywords.length : 0;
      parts.push(`${wordCount} 个词`);
      if (raw.sourceKeyword) parts.push(`「${raw.sourceKeyword}」`);
    }
    return parts.join(' · ');
  }

  /**
   * 把 ISO 8601 时间字符串格式化为短日期 MM-DD
   * @param {string} iso - ISO 8601 时间字符串
   * @returns {string} MM-DD 或空字符串（解析失败）
   */
  function formatDateShort(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${mm}-${dd}`;
    } catch (e) {
      return '';
    }
  }

  /**
   * 切换单条选中态（多选累加）
   * @param {string} id
   */
  function onToggleSelect(id) {
    const set = state.midStation.selectedIds;
    if (set.has(id)) set.delete(id);
    else set.add(id);
    renderListToolbar();
    renderMidStationList();
    renderBottomCTA();
    const row = Array.from(dom.listArea.querySelectorAll('.list-item')).find(node => node.dataset.id === id);
    row?.querySelector('.list-item-checkbox')?.focus();
  }

  /**
   * 删除单条
   * 删除前在本地保留 item 副本，供「撤销」按钮通过 RESTORE_MID_STATION_ITEMS 还原
   * @param {string} id
   */
  async function onDeleteItem(id) {
    const snapshot = state.midStation.items.find(it => it.id === id);
    const resp = await sendMessage({ type: 'DELETE_MID_STATION_ITEM', id });
    if (resp?.ok) {
      state.midStation.selectedIds.delete(id);
      if (snapshot) {
        const labelHint = snapshot.title ? ` · ${truncate(snapshot.title, 18)}` : '';
        showUndoBanner(`已删除 1 条${labelHint}`, [snapshot]);
      }
    } else {
      // 失败：打印诊断日志，方便结合 sw console 定位是 sw 找不到 id 还是 sendMessage 整体失败
      console.warn('[XHS Helper] DELETE 失败 id=' + id + ' · 本地 snapshot=', snapshot,
        ' · sw resp=', resp);
      showBanner('error', '删除失败');
    }
    // 等 MID_STATION_UPDATE 回来后刷新
  }

  // ==================== ⑥ 底部 CTA ====================

  /**
   * 渲染底部本地导出 CTA
   */
  function renderBottomCTA() {
    const node = dom.bottomCta;
    clearNode(node);

    const selectedCount = state.midStation.selectedIds.size;
    const totalCount = state.midStation.items.length;

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'cta-download';
    dlBtn.textContent = selectedCount > 0
      ? `导出选中数据 (${selectedCount})`
      : (totalCount > 0 ? `导出全部数据 (${totalCount})` : '导出本地文件');
    dlBtn.disabled = totalCount === 0;
    dlBtn.addEventListener('click', () => onDownloadClick(selectedCount, totalCount));
    node.appendChild(dlBtn);
  }

  /**
   * 该页面类型是否需要展示列表上下的采集设置 + 快捷按钮（empty-page / search-page）
   * @returns {Array<{target: string, text: string}>|null} 配置数组；null 表示当前页不展示
   */
  function getListExtraActionsCfg() {
    return {
      'empty-page': [{ target: 'page-notes', text: '采集本页笔记' }],
      'search-page': [
        { target: 'page-notes', text: '采本页笔记' },
        { target: 'keyword', text: '采下拉词' },
      ],
    }[state.currentPage.type] || null;
  }

  /**
   * 列表上方采集设置条 —— 2026-05-12 后不再渲染（采集数量统一由 ⚙ 设置 modal 管理）
   */
  function renderListTopActions() {
    const node = dom.listTopActions;
    if (!node) return;
    clearNode(node);
    node.hidden = true;
  }

  /**
   * 下载按钮点击：选中=0 时确认是否导出全部；否则直接弹 ExportModal
   * @param {number} selectedCount
   * @param {number} totalCount
   */
  async function onDownloadClick(selectedCount, totalCount) {
    if (totalCount === 0) {
      showBanner('info', '中转站为空，无可导出数据');
      return;
    }
    if (selectedCount === 0) {
      const confirmed = await openConfirmModal({
        title: '导出全部数据？',
        desc: `当前未选中任何数据，是否导出全部 ${totalCount} 条？`,
      });
      if (!confirmed) return;
    }
    openExportModal();
  }

  /**
   * 控制台「下载本笔记图片/视频」回调
   * 从中转站找到当前笔记对应的 item，把它的 images 走 SaveManager 单笔记打包
   */
  async function onDownloadCurrentNoteMedia() {
    const noteId = state.currentPage?.context?.noteId;
    if (!noteId) {
      showBanner('error', '当前页未识别到 noteId');
      return;
    }
    const item = state.midStation.items.find(it => it.id === `note-${noteId}`);
    if (!item) {
      showBanner('info', '请先采集本笔记后再下载媒体');
      return;
    }
    try {
      showBanner('info', '开始打包，请稍候…');
      await window.SaveManager.exportSingleNoteMedia(item.raw, (done, total) => {
        // 简单进度提示，不开新 banner 避免抖动
        console.log(`[XHS Helper] 媒体下载进度 ${done}/${total}`);
      });
      showBanner('success', '本笔记图片/视频已下载');
    } catch (e) {
      showBanner('error', `下载失败：${e.message}`);
    }
  }

  // ==================== Modal 层 ====================

  /**
   * 打开 ExportModal
   * 默认选中 ZIP，状态保存在 modal.payload.format
   */
  function openExportModal() {
    state.modal = { type: 'export', payload: { format: 'zip' } };
    renderExportModalOptions();
    showModal(dom.exportModal, '.export-option.selected');
  }

  /**
   * 关闭 ExportModal
   */
  function closeExportModal() {
    state.modal = { type: 'none', payload: null };
    hideModal(dom.exportModal);
  }

  /**
   * 渲染 ExportModal 的 4 张格式卡片
   */
  function renderExportModalOptions() {
    const container = dom.exportModal.querySelector('#export-options');
    clearNode(container);
    const selectedFormat = state.modal.payload?.format || 'zip';
    EXPORT_FORMAT_OPTIONS.forEach(opt => {
      const card = el('button', 'export-option' + (opt.value === selectedFormat ? ' selected' : ''));
      card.type = 'button';
      card.dataset.format = opt.value;
      card.setAttribute('aria-pressed', String(opt.value === selectedFormat));
      card.appendChild(el('div', 'format-name', opt.name));
      card.appendChild(el('small', null, opt.desc));
      card.addEventListener('click', () => {
        state.modal.payload.format = opt.value;
        renderExportModalOptions();
        container.querySelector(`[data-format="${opt.value}"]`)?.focus();
      });
      container.appendChild(card);
    });

    // 同步描述文案（选中数 / 全部）
    const desc = dom.exportModal.querySelector('#export-modal-desc');
    const selectedCount = state.midStation.selectedIds.size;
    const targetCount = selectedCount > 0 ? selectedCount : state.midStation.items.length;
    desc.textContent = `将${selectedCount > 0 ? '选中的' : '全部'} ${targetCount} 条数据导出到本地文件。`;
  }

  /**
   * 点击 ExportModal [下载]
   * 从中转站拿数据 → SaveManager.exportFromMidStation
   */
  async function onExportConfirm() {
    const format = state.modal.payload?.format || 'zip';
    const selectedCount = state.midStation.selectedIds.size;
    const sourceItems = selectedCount > 0
      ? state.midStation.items.filter(it => state.midStation.selectedIds.has(it.id))
      : state.midStation.items.slice();

    if (sourceItems.length === 0) {
      showBanner('error', '没有可导出的数据');
      return;
    }
    closeExportModal();
    showBanner('info', '导出中，请稍候…');

    try {
      const result = await window.SaveManager.exportFromMidStation(sourceItems, format);
      const successText = `导出完成（${sourceItems.length} 条 / ${format.toUpperCase()}）`;
      // 已知 filename → 把 banner 升级为带"在下载夹查看"按钮的 action banner
      const filename = result?.filename;
      if (filename) {
        showBanner('success', successText, {
          actionLabel: '在下载夹查看',
          duration: ACTION_BANNER_DURATION,
          onAction: () => revealDownload(filename),
        });
      } else {
        showBanner('success', successText);
      }
    } catch (e) {
      showBanner('error', `导出失败：${e.message}`);
    }
  }

  /**
   * 在下载夹中定位刚刚导出的文件
   * 通过 chrome.downloads.search 按 filename 后缀匹配最近一次下载，找到后调用 show 弹出文件管理器
   * @param {string} filename - exportFromMidStation 返回的文件名（不含路径）
   */
  function revealDownload(filename) {
    if (!filename || !chrome.downloads?.search) return;
    chrome.downloads.search(
      { limit: 10, orderBy: ['-startTime'] },
      (items) => {
        if (chrome.runtime.lastError) {
          console.warn('[XHS Helper] 下载查询失败:', chrome.runtime.lastError.message);
          showBanner('error', '无法定位下载文件');
          return;
        }
        const target = (items || []).find(it => it?.filename && it.filename.endsWith(filename));
        if (target) {
          chrome.downloads.show(target.id);
        } else if (chrome.downloads.showDefaultFolder) {
          chrome.downloads.showDefaultFolder();
        } else {
          showBanner('info', `请到下载夹查找：${filename}`);
        }
      },
    );
  }

  /**
   * 打开通用确认 Modal，返回 Promise<boolean>
   * @param {{title: string, desc: string, confirmText?: string, cancelText?: string}} opts
   * @returns {Promise<boolean>}
   */
  function openConfirmModal(opts) {
    return new Promise(resolve => {
      const modal = dom.confirmModal;
      modal.querySelector('#confirm-modal-title').textContent = opts.title || '确认';
      modal.querySelector('#confirm-modal-desc').textContent = opts.desc || '';
      const okBtn = modal.querySelector('#confirm-modal-confirm');
      const cancelBtn = modal.querySelector('#confirm-modal-cancel');
      okBtn.textContent = opts.confirmText || '确认';
      cancelBtn.textContent = opts.cancelText || '取消';
      showModal(modal, '#confirm-modal-cancel');

      /**
       * 清理监听器并关闭 modal
       */
      const cleanup = () => {
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        hideModal(modal);
      };
      const onOk = () => { cleanup(); resolve(true); };
      const onCancel = () => { cleanup(); resolve(false); };
      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
    });
  }

  // ==================== 消息层 ====================

  /**
   * 建立 port 长连接 + 注册消息监听
   */
  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: 'sidepanel' });
    } catch (e) {
      console.warn('[XHS Helper] 建立 port 失败:', e.message);
      setTimeout(connectPort, PORT_RECONNECT_DELAY);
      return;
    }

    port.onMessage.addListener(handlePortMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      // Port 断开是正常生命周期（如 sw 重启），延迟重连
      setTimeout(connectPort, PORT_RECONNECT_DELAY);
    });

    // 握手：告诉 sw 当前 tabId
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;
      state.currentPage.tabId = tabId || null;
      try {
        port.postMessage({ type: 'SIDEPANEL_HELLO', tabId });
      } catch (e) {
        console.warn('[XHS Helper] SIDEPANEL_HELLO 发送失败:', e.message);
      }
    });
  }

  /** PAGE_TYPE_CHANGED 可来自后台标签页；始终重新确认当前活动页。 */
  async function syncActivePage() {
    const version = ++pageRequestVersion;
    const response = await sendMessage({ type: 'GET_PAGE_TYPE' });
    if (version !== pageRequestVersion || !response || response.tabId === undefined) return;
    state.currentPage = {
      type: response.pageType || 'unsupported',
      context: response.context || {},
      tabId: response.tabId,
    };
    renderStatusBar();
    renderConsoleArea();
    renderListTopActions();
  }

  /**
   * port 消息分发
   * @param {Object} msg
   */
  function handlePortMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      // 来自 sw：中转站变更 → 重新拉全量数据
      case 'MID_STATION_UPDATE':
        refreshMidStation();
        break;
      // 来自 sw：当前 tab 页面类型变化
      case 'PAGE_TYPE_CHANGED':
        syncActivePage();
        break;
      // 来自 active-collector.js（经 sw 转发）：采集进度回报
      case 'COLLECT_PROGRESS':
        handleCollectProgress(msg);
        break;
      // 兼容：旧 XHS_DATA_UPDATE 不影响中转站，忽略即可
      case 'XHS_DATA_UPDATE':
        break;
      default:
        break;
    }
  }

  /**
   * 处理来自 active-collector 的采集进度回报
   * 根据 target 更新对应控制台的进度文案 / 终态后清掉 collecting 标记
   * stage 'detail-start'/'detail-progress'/'detail-skip' 表示 creator-notes 详情阶段
   * @param {{stage: string, target: string, scrolled?: number, detailScrolled?: number, detailTotal?: number, message?: string}} msg
   */
  function handleCollectProgress(msg) {
    const fromTabId = msg._fromTabId;
    const isTerminal = msg.stage === 'done' || msg.stage === 'stopped' || msg.stage === 'error';
    if (fromTabId !== undefined && fromTabId !== null) {
      if (isTerminal) {
        state.collectionProgress.delete(fromTabId);
      } else if (['start', 'scroll', 'detail-start', 'detail-progress', 'detail-skip'].includes(msg.stage)) {
        const previous = state.collectionProgress.get(fromTabId);
        let label = msg.stage === 'scroll' ? `列表阶段：已滚动 ${msg.scrolled || 0} 次` : '准备采集…';
        if (msg.stage.startsWith('detail-')) label = `详情阶段：${msg.detailScrolled || 0} / ${msg.detailTotal || 0} 篇`;
        if (previous?.target === msg.target && msg.stage !== 'start') {
          previous.label = label;
        } else {
          state.collectionProgress.set(fromTabId, { target: msg.target, label, stopping: false });
        }
      }
      if (state.currentPage.tabId === fromTabId) renderConsoleArea();
    }
    const cs = state.consoleState;
    if (msg.target === 'comments') {
      cs.commentScrolled = msg.scrolled || cs.commentScrolled || 0;
      if (isTerminal) cs.commentCollecting = false;
      if (state.currentPage.type === 'note-detail') renderConsoleArea();
    } else if (msg.target === 'creator-notes') {
      if (msg.stage === 'detail-start' || msg.stage === 'detail-progress' || msg.stage === 'detail-skip') {
        // 详情阶段：单独计数，不动 creatorScrolled
        cs.creatorDetailTotal = msg.detailTotal || cs.creatorDetailTotal || 0;
        cs.creatorDetailScrolled = msg.detailScrolled || cs.creatorDetailScrolled || 0;
      } else {
        cs.creatorScrolled = msg.scrolled || cs.creatorScrolled || 0;
      }
      if (isTerminal) cs.creatorCollecting = false;
      if (state.currentPage.type === 'profile') renderConsoleArea();
    } else if (msg.target === 'page-notes' && fromTabId === state.currentPage.tabId) {
      // 空页/搜索页 feed：无控制台 UI，仅 banner 提示
      if (msg.stage === 'done') showBanner('success', `本页笔记采集完成（滚动 ${msg.scrolled} 次）`);
      else if (msg.stage === 'stopped') showBanner('info', '已停止本页笔记采集');
    }
    if (msg.stage === 'error' && msg.message && fromTabId === state.currentPage.tabId) {
      showBanner('error', `采集错误：${msg.message}`);
    } else if (fromTabId === state.currentPage.tabId && msg.target === 'creator-notes' && msg.stage === 'done') {
      showBanner(msg.partial ? 'info' : 'success', msg.message || '博主笔记采集完成');
    } else if (fromTabId === state.currentPage.tabId && msg.stage === 'stopped') {
      showBanner('info', '采集已停止');
    }
  }

  /**
   * 从 sw 拉取最新中转站全量数据，刷新列表 + 控制台（下拉词组）+ 工具栏 + CTA
   */
  async function refreshMidStation() {
    const resp = await sendMessage({ type: 'GET_MID_STATION' });
    const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
    state.midStation.items = items;
    // 清理已不存在的选中 id
    const allIds = new Set(items.map(it => it.id));
    state.midStation.selectedIds.forEach(id => {
      if (!allIds.has(id)) state.midStation.selectedIds.delete(id);
    });
    renderListToolbar();
    renderMidStationList();
    renderBottomCTA();
  }

  /**
   * 初次加载，拉取页面类型
   */
  async function initialFetch() {
    await syncActivePage();
    // 恢复用户上次输入的三个采集数量（评论 / feed / 博主），跨会话一致
    // 迁移策略：优先读 xhs_count_*；不存在则从旧 key（xhs_collect_count → 全部三个；
    // 退化 xhs_comment_count → comment；xhs_page_notes_count → feed）迁移；最后写回新 key + 清理旧 key
    try {
      const stored = await new Promise((resolve) => {
        chrome.storage.local.get(
          [COUNT_COMMENTS_KEY, COUNT_FEED_KEY, COUNT_CREATOR_KEY,
            LEGACY_COLLECT_COUNT_KEY, LEGACY_COMMENT_COUNT_KEY, LEGACY_PAGE_NOTES_COUNT_KEY],
          (r) => { void chrome.runtime.lastError; resolve(r); },
        );
      });
      const cs = state.consoleState;
      const readN = (k) => {
        const n = parseInt(stored?.[k], 10);
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      const legacyCollect = readN(LEGACY_COLLECT_COUNT_KEY);
      const legacyComment = readN(LEGACY_COMMENT_COUNT_KEY);
      const legacyPage = readN(LEGACY_PAGE_NOTES_COUNT_KEY);
      cs.commentCount = readN(COUNT_COMMENTS_KEY) || legacyComment || legacyCollect || DEFAULT_COMMENT_COUNT;
      cs.feedCount = readN(COUNT_FEED_KEY) || legacyPage || legacyCollect || DEFAULT_FEED_COUNT;
      cs.creatorCount = readN(COUNT_CREATOR_KEY) || legacyCollect || DEFAULT_CREATOR_COUNT;
      // 把当前值写回新 key（保证 inline-buttons / floatball 总能读到）
      persistCollectCounts({
        commentCount: cs.commentCount,
        feedCount: cs.feedCount,
        creatorCount: cs.creatorCount,
      });
      // 清理旧 key
      chrome.storage.local.remove([LEGACY_COLLECT_COUNT_KEY, LEGACY_COMMENT_COUNT_KEY, LEGACY_PAGE_NOTES_COUNT_KEY]);
    } catch (e) { /* storage 读取失败维持默认值 */ }
    renderProductBar();
    renderStatusBar();
    renderConsoleArea();
    renderListTopActions();
    renderBottomCTA();
    await refreshMidStation();
  }

  // ==================== 初始化 ====================

  /**
   * 缓存 DOM 引用 + 绑定全局事件
   */
  function bindStaticElements() {
    dom.productBar = document.getElementById('product-bar');
    dom.statusBar = document.getElementById('status-bar');
    dom.consoleArea = document.getElementById('console-area');
    dom.listToolbar = document.getElementById('list-toolbar');
    dom.listTopActions = document.getElementById('list-top-actions');
    dom.listArea = document.getElementById('mid-station-list');
    dom.bottomCta = document.getElementById('bottom-cta');
    dom.topBanner = document.getElementById('top-banner');
    dom.exportModal = document.getElementById('export-modal');
    dom.confirmModal = document.getElementById('confirm-modal');
    dom.settingsModal = document.getElementById('settings-modal');

    bindModalKeyboard(dom.exportModal, '#export-modal-cancel');
    bindModalKeyboard(dom.confirmModal, '#confirm-modal-cancel');
    bindModalKeyboard(dom.settingsModal, '#settings-modal-cancel');

    // ExportModal 按钮
    document.getElementById('export-modal-cancel').addEventListener('click', closeExportModal);
    document.getElementById('export-modal-confirm').addEventListener('click', onExportConfirm);

    // SettingsModal 按钮
    document.getElementById('settings-modal-cancel').addEventListener('click', closeSettingsModal);
    document.getElementById('settings-modal-confirm').addEventListener('click', onSettingsConfirm);

    // SettingsModal 三个 input 挂实时校验：input 事件即时切换视觉态 + 更新 helper text
    ['settings-comment-count', 'settings-feed-count', 'settings-creator-count'].forEach((id) => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('input', syncSettingsValidity);
    });
  }

  /**
   * 顶层启动入口
   */
  function start() {
    try {
      bindStaticElements();
      // 启动时恢复分组折叠态。chrome.storage.local 是异步读，如果中转站数据已到达
      // (port 已先返回 items)，需触发一次重渲应用恢复后的折叠态。
      // 注：port 数据先到时会渲染两次（默认全展开 → 恢复折叠态），属可接受的轻微闪烁；
      // 若需消除，可延迟 connectPort() 至此回调完成后再调用。
      chrome.storage.local.get(GROUP_COLLAPSED_STORAGE_KEY, (res) => {
        if (chrome.runtime.lastError) {
          console.warn('[XHS Helper] 折叠态读取失败:', chrome.runtime.lastError.message);
          return;
        }
        const saved = res[GROUP_COLLAPSED_STORAGE_KEY];
        if (saved && typeof saved === 'object') {
          Object.assign(state.midStation.groupCollapsed, saved);
          if (state.midStation.items.length > 0) renderMidStationList();
        }
      });
      connectPort();
      // 同一标签页再次被激活时，后台缓存未变化，不一定会广播页面类型。
      chrome.tabs.onActivated.addListener(() => { syncActivePage(); });
      initialFetch().catch(e => {
        console.warn('[XHS Helper] initialFetch 异常:', e.message);
      });
    } catch (e) {
      // 兜底：渲染权限缺失占位（spec §7 权限缺失边界态）
      console.error('[XHS Helper] 初始化失败:', e);
      document.body.textContent = '扩展权限异常，请前往 chrome://extensions 重新授权 XHS Helper';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
