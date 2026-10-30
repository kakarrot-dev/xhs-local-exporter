/**
 * XHS Helper Float Ball · v2（中转站重构 · 2026-05-11）
 * 职责：在小红书页面注入悬浮球；单击弹快捷面板，双击/右键直接打开侧边栏
 * 运行环境：Content Script (ISOLATED world)
 * 上游：background/service-worker.js 推送 MID_STATION_UPDATE / PAGE_TYPE_CHANGED
 * 下游：chrome.runtime.sendMessage 触发 OPEN_SIDE_PANEL / ACTIVE_COLLECT / GET_PAGE_TYPE / GET_MID_STATION
 *
 * 交互（评审稿 §9）：
 *   - 单击：切换快捷面板显隐（页面外区域点击关闭）
 *   - 双击 / 右键：直接打开完整侧边栏（兜底，绕过面板）
 *   - 拖动：超过阈值后判定为拖动，结束时持久化位置 chrome.storage.local.xhs_floatball_position
 *   - 跨页面：始终常驻显示（不再随侧边栏开合隐藏）
 *
 * 视觉（评审稿 §9 mock）：
 *   - 48px 圆球，Claude Cream 琥珀底，暖白字"助手"
 *   - 角标：白底红字，0 隐藏，>99 显示 "99+"
 *   - 面板：白底，圆角 8px，260px 宽，阴影 0 8px 24px rgba(0,0,0,0.12)
 */

(function initFloatball() {
  if (window.__XHS_FLOATBALL_V2_INITED__) return;
  window.__XHS_FLOATBALL_V2_INITED__ = true;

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
   * callback 在任意终态都会被调用一次（保证外部按钮 disabled 等状态能恢复）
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
      console.warn('[XHS Helper] floatball sendMessage 失败:', e.message);
      cb(null);
    }
  }

  // ============================================================
  // 常量
  // ============================================================

  /** 悬浮球直径（像素，评审稿 §9 mock） */
  const BALL_SIZE = 48;
  /** 默认距视口右下角的偏移 */
  const DEFAULT_OFFSET = 24;
  /** 拖动判定阈值（像素），低于此距离视为单击 */
  const DRAG_THRESHOLD = 4;
  /** 双击判定时间窗口（毫秒） */
  const DOUBLE_CLICK_WINDOW = 320;
  /** 快捷面板宽度（与评审稿 §9 mock 一致） */
  const PANEL_WIDTH = 260;
  /** 快捷面板与悬浮球垂直间距 */
  const PANEL_GAP = 12;
  /** 角标显示上限，超过显示 "99+" */
  const BADGE_OVERFLOW = 99;
  /** chrome.storage.local 中存悬浮球坐标的 key */
  const POSITION_STORAGE_KEY = 'xhs_floatball_position';
  /** 角标更新（GET_MID_STATION）节流间隔 */
  const BADGE_FETCH_THROTTLE = 250;
  /** 容器 DOM id（用于查找/防重） */
  const BALL_ID = 'xhs-helper-floatball-v2';
  const PANEL_ID = 'xhs-helper-quickpanel-v2';
  /** 顶部 z-index（页面常驻，确保不被业务遮挡） */
  const TOP_Z = 2147483647;
  /** 主动采集按钮 "已采集 ✓" 反馈时长（毫秒，与 inline-buttons.js 对齐，给用户更多确认时间） */
  const ACTION_FEEDBACK_MS = 1600;
  /** 快捷面板与视口边界最小留白（用于 flip 兜底） */
  const PANEL_EDGE_MARGIN = 8;
  /** chrome.storage.local 中"首次双击 / 右键引导气泡是否展示过"的 key */
  const HINT_SHOWN_STORAGE_KEY = 'xhs_floatball_hint_shown';
  /** 首次气泡自动消失时长（毫秒） */
  const HINT_DURATION = 5000;
  /** 首次气泡延迟展示（让悬浮球先就位） */
  const HINT_INITIAL_DELAY = 1200;

  /**
   * 页面类型 → 快捷面板配置
   * label：状态行主文案；hint：副提示；actions：1-2 个采集按钮
   * 评审稿 §9 mock：详情页 = 采笔记 + 采评论
   * @typedef {{ target: string, label: string }} PanelAction
   */
  const PANEL_CONFIG = {
    'note-detail': {
      label: '帖子详情',
      hint: '可采笔记 + 评论 + 图片',
      actions: [
        { target: 'note-detail', label: '采笔记' },
        { target: 'comments', label: '采评论' },
      ],
    },
    'profile': {
      label: '博主主页',
      hint: '可采资料 / 帖子列表 / 完整帖子',
      actions: [
        { target: 'creator-profile', label: '采集博主资料' },
        { target: 'creator-notes', label: '采集博主帖子列表' },
        { target: 'creator-notes', label: '采集博主完整帖子', options: { withDetail: true } },
      ],
    },
    'search-page': {
      label: '搜索结果',
      hint: '可采下拉词 + 本页笔记',
      actions: [
        { target: 'keyword', label: '采下拉词' },
        { target: 'page-notes', label: '采本页笔记' },
      ],
    },
    'empty-page': {
      label: '推荐 / 发现',
      hint: '可采当前 feed 笔记',
      actions: [
        { target: 'page-notes', label: '采本页笔记' },
      ],
    },
    'unsupported': {
      label: '非小红书页面',
      hint: '请打开小红书页面再采集',
      actions: [],
    },
  };

  // ============================================================
  // 状态
  // ============================================================

  /**
   * 悬浮球运行时状态（闭包封装，CLAUDE.md 禁止新增全局变量）
   */
  const state = {
    /** 中转站总条数（角标用） */
    badgeCount: 0,
    /** 快捷面板是否展开 */
    panelOpen: false,
    /** 悬浮球当前坐标（相对视口左上） */
    position: { x: 0, y: 0 },
    /** 当前活动 tab 的页面类型 */
    pageType: 'unsupported',
    /** 当前活动 tab 的上下文（搜索词 / 博主昵称等） */
    pageContext: {},
    /** 最近一次 GET_MID_STATION 触发时间，避免 burst */
    lastBadgeFetchAt: 0,
    /** 单击 / 双击 区分定时器 */
    clickTimer: null,
  };

  // ============================================================
  // DOM 构建
  // ============================================================

  /**
   * 创建悬浮球元素
   * @returns {HTMLDivElement} 悬浮球容器
   */
  function createBallElement() {
    const el = document.createElement('div');
    el.id = BALL_ID;
    el.className = 'xhs-helper-fb-ball';
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', '小红书助手');
    el.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'xhs-helper-fb-ball-label';
    label.textContent = '助手';
    el.appendChild(label);

    const badge = document.createElement('span');
    badge.className = 'xhs-helper-fb-badge';
    badge.id = BALL_ID + '-badge';
    badge.style.display = 'none';
    el.appendChild(badge);

    document.body.appendChild(el);
    return el;
  }

  /**
   * 创建快捷面板容器骨架（内容动态填充）
   * @returns {HTMLDivElement} 面板容器
   */
  function createPanelElement() {
    const el = document.createElement('div');
    el.id = PANEL_ID;
    el.className = 'xhs-helper-fb-panel';
    el.style.display = 'none';
    document.body.appendChild(el);
    return el;
  }

  /**
   * 注入悬浮球与面板的样式表（限定 .xhs-helper-fb- 前缀，避免污染小红书）
   */
  function injectStyles() {
    if (document.getElementById('xhs-helper-fb-styles')) return;
    const style = document.createElement('style');
    style.id = 'xhs-helper-fb-styles';
    style.textContent = FLOATBALL_CSS;
    document.head.appendChild(style);
  }

  /** 悬浮球与面板的内嵌 CSS（评审稿 §9 视觉） */
  const FLOATBALL_CSS = `
.xhs-helper-fb-ball {
  position: fixed;
  width: ${BALL_SIZE}px;
  height: ${BALL_SIZE}px;
  border-radius: 50%;
  background: #b7791f;
  color: #fff8f3;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 600;
  cursor: grab;
  z-index: ${TOP_Z};
  box-shadow: 0 4px 12px rgba(183, 121, 31, 0.28);
  user-select: none;
  touch-action: none;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
              box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1),
              transform 140ms cubic-bezier(0.16, 1, 0.3, 1);
  font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.xhs-helper-fb-ball:hover {
  transform: translateY(-1px) scale(1.03);
  background: #9f6819;
  box-shadow: 0 6px 16px rgba(183, 121, 31, 0.36);
}
.xhs-helper-fb-ball.is-dragging {
  cursor: grabbing;
  transform: scale(1.08);
  box-shadow: 0 10px 24px rgba(183, 121, 31, 0.42);
}
.xhs-helper-fb-ball:focus-visible,
.xhs-helper-fb-pill:focus-visible,
.xhs-helper-fb-open-sidebar:focus-visible,
.xhs-helper-fb-hint-close:focus-visible {
  outline: 2px solid #b7791f;
  outline-offset: 3px;
}
.xhs-helper-fb-ball-label {
  pointer-events: none;
}
.xhs-helper-fb-badge {
  position: absolute;
  top: -6px;
  right: -6px;
  background: #fff8f3;
  color: #8a5a12;
  border: 1px solid #b7791f;
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 10px;
  min-width: 18px;
  height: 16px;
  box-sizing: border-box;
  text-align: center;
  pointer-events: none;
  line-height: 14px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
/* 溢出态：>99 用更宽的胶囊，避免 "99+" 三字符被挤压 */
.xhs-helper-fb-badge.is-overflow {
  min-width: 22px;
  padding: 1px 6px;
  font-size: 9px;
  letter-spacing: -0.5px;
}
/* 首次提示气泡：黑底白字，指向悬浮球 */
.xhs-helper-fb-hint {
  position: fixed;
  z-index: ${TOP_Z};
  padding: 8px 12px;
  background: #29271d;
  color: #f8f7f2;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.4;
  max-width: 240px;
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.25);
  pointer-events: auto;
  opacity: 0;
  transform: translateY(4px);
  transition: opacity 0.2s ease, transform 0.2s ease;
  font-family: inherit;
}
.xhs-helper-fb-hint.is-visible {
  opacity: 1;
  transform: translateY(0);
}
.xhs-helper-fb-hint-close {
  margin-left: 8px;
  color: #bbb6a8;
  cursor: pointer;
  background: none;
  border: none;
  font-size: 12px;
  font-family: inherit;
  padding: 0;
}
.xhs-helper-fb-hint-close:hover { color: #fff8f3; }
.xhs-helper-fb-panel {
  position: fixed;
  width: min(${PANEL_WIDTH}px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  background: #ffffff;
  border: 1px solid #d8d2c3;
  border-radius: 12px;
  box-shadow: 0 8px 24px rgba(41, 39, 29, 0.14);
  padding: 16px;
  font-size: 13px;
  color: #29271d;
  z-index: ${TOP_Z};
  font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  box-sizing: border-box;
}
.xhs-helper-fb-panel .xhs-helper-fb-header {
  font-size: 14px;
  color: #29271d;
  overflow-wrap: anywhere;
  margin-bottom: 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid #e5e0d4;
}
.xhs-helper-fb-panel .xhs-helper-fb-header .xhs-helper-fb-header-label {
  font-weight: 600;
  display: block;
  margin-bottom: 2px;
}
.xhs-helper-fb-panel .xhs-helper-fb-header .xhs-helper-fb-header-hint {
  font-size: 11px;
  color: #6d675b;
}
.xhs-helper-fb-panel .xhs-helper-fb-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.xhs-helper-fb-panel .xhs-helper-fb-actions:empty {
  display: none;
}
.xhs-helper-fb-pill {
  background: #f8f7f2;
  color: #8a5a12;
  border: 1px solid #d8d2c3;
  border-radius: 8px;
  min-width: 0;
  min-height: 40px;
  padding: 8px;
  line-height: 1.4;
  font-size: 12px;
  cursor: pointer;
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(41, 39, 29, 0.10), 0 3px 8px rgba(41, 39, 29, 0.05);
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
              border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
              color 180ms cubic-bezier(0.16, 1, 0.3, 1),
              box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1),
              transform 140ms cubic-bezier(0.16, 1, 0.3, 1),
              opacity 180ms cubic-bezier(0.16, 1, 0.3, 1);
  font-family: inherit;
}
.xhs-helper-fb-pill:hover {
  background: #eadfc8;
  border-color: #b7791f;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(41, 39, 29, 0.12), 0 7px 16px rgba(41, 39, 29, 0.08);
}
.xhs-helper-fb-pill:active {
  background: #e6d7b7;
  transform: translateY(1px) scale(0.98);
}
.xhs-helper-fb-pill:disabled {
  color: #8d8575;
  background: #f0eee6;
  border-color: #e5e0d4;
  box-shadow: none;
  opacity: 0.78;
  cursor: not-allowed;
}
.xhs-helper-fb-pill.is-success {
  background: #dce8d6;
  color: #4b6f3d;
  border-color: #4b6f3d;
}
.xhs-helper-fb-status {
  margin: 0 0 10px;
  color: #78370e;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.xhs-helper-fb-status:empty { display: none; }
.xhs-helper-fb-summary {
  padding: 8px 12px;
  background: #f0eee6;
  border-radius: 8px;
  font-size: 12px;
  color: #6d675b;
  margin-bottom: 10px;
}
.xhs-helper-fb-open-sidebar {
  display: block;
  width: 100%;
  background: none;
  border: 1px solid #b7791f;
  color: #8a5a12;
  min-height: 42px;
  padding: 9px 12px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12px;
  text-align: center;
  font-family: inherit;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(41, 39, 29, 0.10), 0 3px 8px rgba(41, 39, 29, 0.05);
  touch-action: manipulation;
  transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
              box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1),
              transform 140ms cubic-bezier(0.16, 1, 0.3, 1);
}
.xhs-helper-fb-open-sidebar:hover {
  background: #eadfc8;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(41, 39, 29, 0.12), 0 7px 16px rgba(41, 39, 29, 0.08);
}
.xhs-helper-fb-open-sidebar:active {
  transform: translateY(1px) scale(0.98);
}

@media (prefers-reduced-motion: reduce) {
  .xhs-helper-fb-ball,
  .xhs-helper-fb-hint,
  .xhs-helper-fb-pill,
  .xhs-helper-fb-open-sidebar {
    transition-duration: 0.01ms;
  }

  .xhs-helper-fb-ball:hover,
  .xhs-helper-fb-ball.is-dragging,
  .xhs-helper-fb-pill:hover,
  .xhs-helper-fb-pill:active,
  .xhs-helper-fb-open-sidebar:hover,
  .xhs-helper-fb-open-sidebar:active {
    transform: none;
  }
}
`;

  // ============================================================
  // 位置与持久化
  // ============================================================

  /**
   * 限制坐标在视口内
   * @param {number} x
   * @param {number} y
   * @returns {{x:number, y:number}}
   */
  function clampPosition(x, y) {
    const maxX = Math.max(0, window.innerWidth - BALL_SIZE);
    const maxY = Math.max(0, window.innerHeight - BALL_SIZE);
    return {
      x: Math.min(Math.max(0, x), maxX),
      y: Math.min(Math.max(0, y), maxY),
    };
  }

  /**
   * 应用位置到 DOM
   * @param {number} x
   * @param {number} y
   */
  function applyPosition(x, y) {
    ball.style.left = x + 'px';
    ball.style.top = y + 'px';
    state.position.x = x;
    state.position.y = y;
    if (state.panelOpen) positionPanel();
  }

  /**
   * 持久化位置到 chrome.storage.local
   * @param {number} x
   * @param {number} y
   */
  function savePosition(x, y) {
    try {
      chrome.storage.local.set({ [POSITION_STORAGE_KEY]: { x, y } }, () => {
        // 仅在 lastError 真实存在时告警，否则忽略（CLAUDE.md 错误处理规范）
        if (chrome.runtime.lastError) {
          console.warn('[XHS Helper] 保存悬浮球位置失败:', chrome.runtime.lastError.message);
        }
      });
    } catch (e) {
      console.warn('[XHS Helper] 保存悬浮球位置异常:', e.message);
    }
  }

  /**
   * 从 chrome.storage.local 读取上次保存的位置，无则用默认右下角
   * @returns {Promise<{x:number, y:number}>}
   */
  function loadPosition() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(POSITION_STORAGE_KEY, (res) => {
          if (chrome.runtime.lastError) {
            console.warn('[XHS Helper] 读取悬浮球位置失败:', chrome.runtime.lastError.message);
            resolve(defaultPosition());
            return;
          }
          const saved = res[POSITION_STORAGE_KEY];
          if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
            resolve(clampPosition(saved.x, saved.y));
          } else {
            resolve(defaultPosition());
          }
        });
      } catch (e) {
        console.warn('[XHS Helper] 读取悬浮球位置异常:', e.message);
        resolve(defaultPosition());
      }
    });
  }

  /**
   * 默认位置 = 视口右下角，距边缘 DEFAULT_OFFSET
   * @returns {{x:number, y:number}}
   */
  function defaultPosition() {
    return clampPosition(
      window.innerWidth - BALL_SIZE - DEFAULT_OFFSET,
      window.innerHeight - BALL_SIZE - DEFAULT_OFFSET,
    );
  }

  // ============================================================
  // 拖动与点击
  // ============================================================

  /** 拖动过程状态（与 state 分开，仅 mousedown 期间有意义） */
  const dragCtx = {
    active: false,
    startX: 0,
    startY: 0,
    ballStartX: 0,
    ballStartY: 0,
    moved: false,
  };

  /**
   * 悬浮球 mousedown：进入拖动等待
   * @param {MouseEvent} e
   */
  function onBallMouseDown(e) {
    if (e.button !== 0) return; // 仅左键
    dragCtx.active = true;
    dragCtx.moved = false;
    dragCtx.startX = e.clientX;
    dragCtx.startY = e.clientY;
    dragCtx.ballStartX = state.position.x;
    dragCtx.ballStartY = state.position.y;
    ball.classList.add('is-dragging');
    e.preventDefault();
  }

  /**
   * 鼠标移动：超过阈值后开始拖拽悬浮球
   * @param {MouseEvent} e
   */
  function onDocMouseMove(e) {
    if (!dragCtx.active) return;
    const dx = e.clientX - dragCtx.startX;
    const dy = e.clientY - dragCtx.startY;
    if (!dragCtx.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
      dragCtx.moved = true;
      // 拖动开始 → 关闭面板（避免面板跟着移动产生跳动）
      if (state.panelOpen) closePanel();
    }
    if (dragCtx.moved) {
      const { x, y } = clampPosition(dragCtx.ballStartX + dx, dragCtx.ballStartY + dy);
      applyPosition(x, y);
    }
  }

  /**
   * 鼠标释放：判定单击 / 双击 / 拖动
   * @param {MouseEvent} e
   */
  function onDocMouseUp(e) {
    if (!dragCtx.active) return;
    dragCtx.active = false;
    ball.classList.remove('is-dragging');
    if (dragCtx.moved) {
      savePosition(state.position.x, state.position.y);
      return;
    }
    // 静止释放 = 点击事件，用单/双击延时区分
    handleBallClick(e);
  }

  /**
   * 区分单击 / 双击：320ms 内第二次点击 → 双击；否则 → 单击
   */
  function handleBallClick() {
    if (state.clickTimer) {
      // 第二次点击在窗口内 → 视为双击
      clearTimeout(state.clickTimer);
      state.clickTimer = null;
      openSidePanel();
      return;
    }
    state.clickTimer = setTimeout(() => {
      state.clickTimer = null;
      togglePanel();
    }, DOUBLE_CLICK_WINDOW);
  }

  /**
   * 悬浮球右键：直接打开侧边栏（评审稿 §9 兜底）
   * @param {MouseEvent} e
   */
  function onBallContextMenu(e) {
    e.preventDefault();
    openSidePanel();
  }

  /**
   * 键盘操作：Enter / Space 展开快捷面板，避免悬浮球只能用鼠标操作。
   * @param {KeyboardEvent} e
   */
  function onBallKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    togglePanel();
  }

  // ============================================================
  // 快捷面板
  // ============================================================

  /**
   * 切换快捷面板显隐
   */
  function togglePanel() {
    if (state.panelOpen) closePanel();
    else openPanel();
  }

  /**
   * 打开快捷面板，并按当前页面类型渲染内容
   */
  function openPanel() {
    renderPanel();
    panel.style.display = 'block';
    state.panelOpen = true;
    positionPanel();
    // 延迟一帧绑定外部点击，避免本次点击立即关闭
    requestAnimationFrame(() => {
      document.addEventListener('mousedown', onOutsideClick, true);
    });
  }

  /**
   * 关闭快捷面板
   */
  function closePanel() {
    panel.style.display = 'none';
    state.panelOpen = false;
    document.removeEventListener('mousedown', onOutsideClick, true);
  }

  /**
   * 点击面板与悬浮球以外的区域 → 关闭面板
   * @param {MouseEvent} e
   */
  function onOutsideClick(e) {
    if (!state.panelOpen) return;
    if (panel.contains(e.target) || ball.contains(e.target)) return;
    closePanel();
  }

  /**
   * 面板定位：优先放在悬浮球上方，空间不足翻到下方；
   * 水平默认右对齐悬浮球，越左侧时翻到左对齐，最终 clamp 在视口内；
   * 上下都越界时强制贴可视区底部，保留 PANEL_EDGE_MARGIN 留白
   */
  function positionPanel() {
    const rect = ball.getBoundingClientRect();
    const panelH = panel.offsetHeight || 200;
    const panelW = panel.offsetWidth || PANEL_WIDTH;
    const viewportH = window.innerHeight;
    const viewportW = window.innerWidth;

    // 垂直：先尝试上方，空间不足翻到下方；若下方也越界则贴底兜底
    let top = rect.top - panelH - PANEL_GAP;
    if (top < PANEL_EDGE_MARGIN) {
      const belowTop = rect.bottom + PANEL_GAP;
      if (belowTop + panelH <= viewportH - PANEL_EDGE_MARGIN) {
        top = belowTop;
      } else {
        top = Math.max(PANEL_EDGE_MARGIN, viewportH - panelH - PANEL_EDGE_MARGIN);
      }
    }

    // 水平：默认右对齐悬浮球，越左侧时翻到左对齐
    let left = rect.right - panelW;
    if (left < PANEL_EDGE_MARGIN) {
      left = Math.min(rect.left, viewportW - panelW - PANEL_EDGE_MARGIN);
    }
    const maxLeft = Math.max(PANEL_EDGE_MARGIN, viewportW - panelW - PANEL_EDGE_MARGIN);
    if (left > maxLeft) left = maxLeft;
    if (left < PANEL_EDGE_MARGIN) left = PANEL_EDGE_MARGIN;

    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  /**
   * 渲染快捷面板内容（按当前 pageType 选择 PANEL_CONFIG）
   */
  function renderPanel() {
    // 清空旧内容（DOM API，避免 innerHTML 与动态数据混用）
    panel.textContent = '';
    const cfg = PANEL_CONFIG[state.pageType] || PANEL_CONFIG['unsupported'];

    panel.appendChild(buildPanelHeader(cfg));
    panel.appendChild(buildPanelActions(cfg));
    const status = document.createElement('div');
    status.className = 'xhs-helper-fb-status';
    status.setAttribute('role', 'status');
    panel.appendChild(status);
    panel.appendChild(buildPanelSummary());
    panel.appendChild(buildPanelOpenSidebarBtn());
  }

  /**
   * 构建面板顶部状态摘要
   * @param {{label:string, hint:string}} cfg
   * @returns {HTMLDivElement}
   */
  function buildPanelHeader(cfg) {
    const header = document.createElement('div');
    header.className = 'xhs-helper-fb-header';
    const labelEl = document.createElement('span');
    labelEl.className = 'xhs-helper-fb-header-label';
    labelEl.textContent = buildHeaderLabel(cfg);
    header.appendChild(labelEl);
    const hintEl = document.createElement('span');
    hintEl.className = 'xhs-helper-fb-header-hint';
    hintEl.textContent = cfg.hint;
    header.appendChild(hintEl);
    return header;
  }

  /**
   * 拼接面板顶部主文案，带页面上下文（搜索词 / 博主 / 笔记 ID）
   * @param {{label:string}} cfg
   * @returns {string}
   */
  function buildHeaderLabel(cfg) {
    const ctx = state.pageContext || {};
    if (state.pageType === 'search-page' && ctx.searchKeyword) {
      return `${cfg.label} · "${ctx.searchKeyword}"`;
    }
    if (state.pageType === 'profile' && ctx.creatorNickname) {
      return `${cfg.label} · @${ctx.creatorNickname}`;
    }
    return cfg.label;
  }

  /**
   * 构建主动采集按钮组
   * @param {{actions: PanelAction[]}} cfg
   * @returns {HTMLDivElement}
   */
  function buildPanelActions(cfg) {
    const wrap = document.createElement('div');
    wrap.className = 'xhs-helper-fb-actions';
    for (const originalAction of cfg.actions || []) {
      const isUserTab = state.pageType === 'search-page'
        && document.querySelector('.content-container .channel.active')?.textContent.trim() === '用户';
      const action = isUserTab && originalAction.target === 'page-notes'
        ? { target: 'search-creators', label: '采本页用户' } : originalAction;
      const btn = document.createElement('button');
      btn.className = 'xhs-helper-fb-pill';
      btn.type = 'button';
      btn.textContent = action.label;
      btn.dataset.target = action.target;
      btn.addEventListener('click', () => onActionClick(btn, action.target, action.options));
      wrap.appendChild(btn);
    }
    return wrap;
  }

  /**
   * 构建底部"已暂存"摘要行
   * @returns {HTMLDivElement}
   */
  function buildPanelSummary() {
    const el = document.createElement('div');
    el.className = 'xhs-helper-fb-summary';
    el.id = 'xhs-helper-fb-summary';
    el.textContent = `已暂存 ${state.badgeCount} 条`;
    return el;
  }

  /**
   * 构建底部"打开完整侧边栏"按钮
   * @returns {HTMLButtonElement}
   */
  function buildPanelOpenSidebarBtn() {
    const btn = document.createElement('button');
    btn.className = 'xhs-helper-fb-open-sidebar';
    btn.type = 'button';
    btn.textContent = '打开完整侧边栏 →';
    btn.addEventListener('click', () => {
      closePanel();
      openSidePanel();
    });
    return btn;
  }

  // ============================================================
  // 与 background 通信
  // ============================================================

  /**
   * 请求 background 打开侧边栏
   */
  function openSidePanel() {
    closePanel();
    safeSendMessage({ type: 'OPEN_SIDE_PANEL' }, () => {
      if (isContextInvalid) return;
      if (chrome.runtime.lastError) {
        console.warn('[XHS Helper] 打开侧边栏失败:', chrome.runtime.lastError.message);
      }
    });
  }

  /**
   * 主动采集按钮点击处理：发 ACTIVE_COLLECT，给按钮一次"已采集"反馈
   * @param {HTMLButtonElement} btn - 点击的按钮 DOM
   * @param {string} target - ACTIVE_COLLECT target 值
   * @param {Object} [options] - 透传给 active-collector 的额外参数（如 withDetail）
   */
  function onActionClick(btn, target, options) {
    btn.disabled = true;
    const originalText = btn.textContent;
    const finalOptions = { ...(options || {}) };
    if (target === 'search-creators' && typeof window.__xhsHelperCollectSearchCreators === 'function') {
      finalOptions.creators = window.__xhsHelperCollectSearchCreators();
    }
    // page-notes 场景需要把 XHS 当前排序筛选项 + DOM 可见卡片（noteId + 展示数字）传给 SW
    if (target === 'page-notes') {
      if (typeof window.__xhsHelperDetectSortBy === 'function') {
        try { finalOptions.sortBy = window.__xhsHelperDetectSortBy(); } catch (e) { /* 检测失败回落 general */ }
      }
      if (typeof window.__xhsHelperCollectFeedNoteCards === 'function') {
        try {
          const cards = window.__xhsHelperCollectFeedNoteCards(0);
          finalOptions.visibleNoteCards = cards;
          finalOptions.visibleNoteIds = cards.map(c => c.noteId);
        } catch (e) { /* DOM 读取失败回落空集 */ }
      }
    }
    if ((target === 'creator-notes' || target === 'creator-full') && typeof window.__xhsHelperCollectFeedNoteCards === 'function') {
      try {
        const cards = window.__xhsHelperCollectFeedNoteCards(0);
        finalOptions.visibleNoteCards = cards;
        finalOptions.visibleNoteIds = cards.map(c => c.noteId);
      } catch (e) { /* DOM 探测失败时保留现有缓存采集行为 */ }
    }
    // 按 target 读对应场景的采集数量（设置 modal 中三个独立配置）
    const FLOATBALL_TARGET_KEY = {
      'page-notes': 'xhs_count_feed',
      'search-creators': 'xhs_count_creator',
      'comments': 'xhs_count_comments',
      'note-full': 'xhs_count_comments',
      'creator-notes': 'xhs_count_creator',
      'creator-full': 'xhs_count_creator',
    };
    const countKey = FLOATBALL_TARGET_KEY[target];
    if (countKey) {
      try {
        chrome.storage.local.get(countKey, (r) => {
          void chrome.runtime.lastError;
          const n = parseInt(r?.[countKey], 10);
          if (Number.isFinite(n) && n > 0) finalOptions.count = n;
          floatballSendActiveCollect(btn, originalText, target, finalOptions);
        });
        return;
      } catch (e) { /* storage 读取失败兜底直接发 */ }
    }
    floatballSendActiveCollect(btn, originalText, target, finalOptions);
  }

  /**
   * 实际发起 ACTIVE_COLLECT 的子流程（从 onActionClick 拆出，方便 page-notes 异步读 count 后调用）
   * @param {HTMLButtonElement} btn
   * @param {string} originalText
   * @param {string} target
   * @param {Object} finalOptions
   */
  function floatballSendActiveCollect(btn, originalText, target, finalOptions) {
    safeSendMessage({ type: 'ACTIVE_COLLECT', target, options: finalOptions }, (res) => {
      btn.disabled = false;
      if (isContextInvalid) return;
      const status = panel.querySelector('.xhs-helper-fb-status');
      const setStatus = (message) => {
        if (status) status.textContent = message;
        if (state.panelOpen) positionPanel();
      };
      const error = chrome.runtime.lastError?.message || (!res?.ok && (res?.error || '未收到采集响应'));
      if (error) {
        setStatus(`采集失败：${error}`);
        return;
      }
      if (target === 'keyword' && res.added === 0) {
        setStatus('未采到下拉词，请在搜索框输入关键词并展开下拉列表后重试。');
        return;
      }
      setStatus(target === 'keyword' ? `已采集 ${res.added} 个词。`
        : target === 'search-creators' ? `已处理 ${res.processed} 条用户卡片摘要。`
          : '采集已发起，可在侧边栏查看进度。');
      btn.classList.add('is-success');
      btn.setAttribute('aria-live', 'polite');
      btn.textContent = target === 'keyword' || target === 'search-creators' ? '已采集 ✓' : '已发起 ✓';
      setTimeout(() => {
        btn.classList.remove('is-success');
        btn.removeAttribute('aria-live');
        btn.textContent = originalText;
      }, ACTION_FEEDBACK_MS);
    });
  }

  /**
   * 拉取中转站条数，更新角标与面板"已暂存"行
   */
  function refreshBadgeCount() {
    if (isContextInvalid) return;
    const now = Date.now();
    if (now - state.lastBadgeFetchAt < BADGE_FETCH_THROTTLE) return;
    state.lastBadgeFetchAt = now;
    safeSendMessage({ type: 'GET_MID_STATION' }, (res) => {
      if (isContextInvalid) return;
      if (chrome.runtime.lastError) {
        // service worker 重启等场景，静默忽略
        return;
      }
      const count = Array.isArray(res?.items) ? res.items.length : 0;
      state.badgeCount = count;
      applyBadge(count);
      updateSummary(count);
    });
  }

  /**
   * 应用角标到 DOM
   * 超过 BADGE_OVERFLOW 时切到 .is-overflow 视觉态，胶囊变宽 + 字号微调避免 "99+" 挤压
   * 同时设置 title，让用户 hover 看到精确数字
   * @param {number} count
   */
  function applyBadge(count) {
    const badge = ball.querySelector('.xhs-helper-fb-badge');
    if (!badge) return;
    if (count <= 0) {
      badge.style.display = 'none';
      badge.textContent = '';
      badge.classList.remove('is-overflow');
      badge.removeAttribute('title');
      return;
    }
    badge.style.display = 'inline-block';
    const overflow = count > BADGE_OVERFLOW;
    badge.classList.toggle('is-overflow', overflow);
    badge.textContent = overflow ? '99+' : String(count);
    badge.title = overflow ? `已暂存 ${count} 条（点击悬浮球查看）` : '';
  }

  /**
   * 更新面板"已暂存"行
   * @param {number} count
   */
  function updateSummary(count) {
    const el = document.getElementById('xhs-helper-fb-summary');
    if (el) el.textContent = `已暂存 ${count} 条`;
  }

  /**
   * 拉取当前活动 tab 的页面类型，刷新面板
   */
  function refreshPageType() {
    if (isContextInvalid) return;
    safeSendMessage({ type: 'GET_PAGE_TYPE' }, (res) => {
      if (isContextInvalid) return;
      if (chrome.runtime.lastError) return;
      if (!res || !res.pageType) return;
      applyPageType(res.pageType, res.context || {});
    });
  }

  /**
   * 应用页面类型变化（只在变化时重渲染面板）
   * @param {string} pageType
   * @param {Object} context
   */
  function applyPageType(pageType, context) {
    const nextContext = context || {};
    const changed = pageType !== state.pageType
      || nextContext.creatorNickname !== state.pageContext.creatorNickname
      || nextContext.searchKeyword !== state.pageContext.searchKeyword;
    state.pageType = pageType;
    state.pageContext = nextContext;
    if (changed && state.panelOpen) renderPanel();
  }

  // ============================================================
  // 消息监听
  // ============================================================

  /**
   * 监听来自 background 的广播
   *   - MID_STATION_UPDATE → 重拉角标 + 面板已暂存
   *   - PAGE_TYPE_CHANGED → 更新当前页面类型
   */
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'MID_STATION_UPDATE') {
      refreshBadgeCount();
      return;
    }
    if (msg.type === 'PAGE_TYPE_CHANGED') {
      applyPageType(msg.pageType, msg.context || {});
      return;
    }
  });

  // 视口 resize：约束悬浮球位置 + 重新定位面板
  window.addEventListener('resize', () => {
    const { x, y } = clampPosition(state.position.x, state.position.y);
    if (x !== state.position.x || y !== state.position.y) {
      applyPosition(x, y);
      savePosition(x, y);
    }
    if (state.panelOpen) positionPanel();
  });

  // ============================================================
  // 初始化
  // ============================================================

  injectStyles();
  const ball = createBallElement();
  const panel = createPanelElement();

  ball.addEventListener('mousedown', onBallMouseDown);
  ball.addEventListener('contextmenu', onBallContextMenu);
  ball.addEventListener('keydown', onBallKeyDown);
  document.addEventListener('mousemove', onDocMouseMove);
  document.addEventListener('mouseup', onDocMouseUp);

  // 异步加载初始位置 → 应用 → 拉取角标 + 页面类型
  loadPosition().then(({ x, y }) => {
    applyPosition(x, y);
    // 首次进入时弹一次轻量引导气泡（"双击 / 右键 可直接打开侧边栏"）
    maybeShowFirstTimeHint();
  });

  refreshBadgeCount();
  refreshPageType();

  /**
   * 仅在首次（chrome.storage.local 中无 HINT_SHOWN_STORAGE_KEY）时弹气泡
   * 文案聚焦在"快捷操作"上，HINT_DURATION 毫秒后自动消失，用户点 × 也立即消失
   * 弹完即把 storage 标记写入，后续访问不再打扰
   */
  function maybeShowFirstTimeHint() {
    try {
      chrome.storage.local.get(HINT_SHOWN_STORAGE_KEY, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res[HINT_SHOWN_STORAGE_KEY]) return;
        setTimeout(showFirstTimeHint, HINT_INITIAL_DELAY);
      });
    } catch (e) {
      console.warn('[XHS Helper] 读取首次提示标记失败:', e.message);
    }
  }

  /** 实际弹气泡的实现 */
  function showFirstTimeHint() {
    const hint = document.createElement('div');
    hint.className = 'xhs-helper-fb-hint';
    const text = document.createElement('span');
    text.textContent = '小贴士：双击 / 右键悬浮球可直接打开侧边栏';
    hint.appendChild(text);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'xhs-helper-fb-hint-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭提示');
    hint.appendChild(close);
    document.body.appendChild(hint);

    // 定位到悬浮球左侧，留 12px 间距；左侧空间不足时翻到右侧
    const ballRect = ball.getBoundingClientRect();
    const hintRect = hint.getBoundingClientRect();
    let left = ballRect.left - hintRect.width - 12;
    if (left < 8) left = ballRect.right + 12;
    let top = ballRect.top + (ballRect.height - hintRect.height) / 2;
    top = Math.max(8, Math.min(top, window.innerHeight - hintRect.height - 8));
    hint.style.left = left + 'px';
    hint.style.top = top + 'px';
    requestAnimationFrame(() => hint.classList.add('is-visible'));

    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      hint.classList.remove('is-visible');
      setTimeout(() => { if (hint.parentNode) hint.parentNode.removeChild(hint); }, 250);
    };
    close.addEventListener('click', dismiss);
    setTimeout(dismiss, HINT_DURATION);

    // 标记已显示过（即便用户没看完也算）
    try {
      chrome.storage.local.set({ [HINT_SHOWN_STORAGE_KEY]: 1 }, () => {
        if (chrome.runtime.lastError) {
          console.warn('[XHS Helper] 写入首次提示标记失败:', chrome.runtime.lastError.message);
        }
      });
    } catch (e) {
      console.warn('[XHS Helper] 写入首次提示标记异常:', e.message);
    }
  }
})();
