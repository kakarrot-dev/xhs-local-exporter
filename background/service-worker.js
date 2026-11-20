/**
 * Background Service Worker
 * 职责：消息路由中枢
 *       - 接收 content script 上报的数据，交给 DataManager 统一管理
 *       - 通过 Port 长连接实时推送给 sidepanel
 * 运行环境：Service Worker (MV3)
 * 依赖：data-manager.js（通过 importScripts 加载，提供全局 dataManager 实例）
 * 上游：extractor.js (XHS_DATA)、floatball.js (OPEN_SIDE_PANEL)
 * 下游：sidepanel.js (XHS_DATA_UPDATE)、floatball.js (PANEL_STATE_CHANGED)
 */

// 加载 DataManager + MidStation 模块
importScripts('data-manager.js', 'mid-station.js');

// ========== 常量 ==========

/** 扩展图标 badge 背景色（Claude Cream amber） */
const BADGE_COLOR = '#b7791f';
/** 小红书页面类型枚举（中转站重构 2026-05-11 新增） */
const PAGE_TYPE = {
  EMPTY: 'empty-page',
  SEARCH: 'search-page',
  NOTE_DETAIL: 'note-detail',
  PROFILE: 'profile',
  UNSUPPORTED: 'unsupported',
};

/**
 * ACTIVE_COLLECT 会话空闲有效期（毫秒）
 * 持续收到当前任务进度时续期；长时间无进度则失效。
 */
const COLLECT_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * target → 该 target 关注的 XHS_DATA apiType 集合
 * 用于 syncToMidStation 在会话内只放行匹配的 apiType
 */
const TARGET_TO_API_TYPES = {
  'page-notes': ['noteList'],
  // comments session 同时关心 noteDetailList/noteList：评论入库前需要笔记标题等元数据，
  // 这两个 apiType 触发时不入新条目，而是 merge 到当前评论条目（2026-05-12 修复 #note-meta）
  'comments': ['comments', 'subComments', 'noteDetailList', 'noteList'],
  // withDetail 模式下，详情阶段会拦截到 noteDetail；通过 noteId 合并到 userNotes 入的笔记条目
  'creator-notes': ['userNotes', 'noteDetailList'],
  'creator-profile': ['userProfile'],
  'creator-full': ['userProfile', 'userNotes'],
  'note-list': ['noteDetailList'],
  'note-detail': ['noteDetailList'],
  'note-images': ['noteDetailList'],
  'note-text': ['noteDetailList'],
  // note-full 采全部：媒体/文案来自 noteDetailList，评论由 active-collector 滚动驱动 comments API
  'note-full': ['noteDetailList', 'comments'],
};

// ========== 中转站重构相关状态 ==========

/**
 * 按 tabId 缓存的页面类型与上下文（搜索词/博主昵称等）
 * @type {Map<number, {type: string, context: Object}>}
 */
const tabPageType = new Map();
let creatorSessionSequence = 0;

/**
 * 每个 tab 最新拦截到的"搜索下拉词候选"
 * 用户主动点击「采下拉词」时把候选转入中转站为新一组
 * @type {Map<number, {keyword: string, candidates: Object[]}>}
 */
const pendingSearchSuggest = new Map();

/**
 * 当前激活的"主动采集会话"
 * 仅会话有效期内的 XHS_DATA 才入中转站（被动浏览不入库 · 2026-05-11 修订）
 * targetCount 为用户期望的采集数量，SW 在每次入库后比对达成情况，达到即主动停止任务（2026-05-12 新增）
 * @type {Map<number, {target: string, apiTypes: Set<string>, targetCount: number, startedAt: number, expiresAt: number}>}
 */
const collectSessions = new Map();

// ========== Side Panel 管理 ==========

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
  .catch(e => console.warn('[XHS Helper] setPanelBehavior failed:', e.message));

/** @type {Map<number, chrome.runtime.Port>} */
const sidePanelPorts = new Map();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sidepanel') {
    port.onMessage.addListener((msg) => {
      if (msg.type === 'SIDEPANEL_HELLO') {
        const tabId = msg.tabId;
        sidePanelPorts.set(tabId, port);
        chrome.tabs.sendMessage(tabId, { type: 'PANEL_STATE_CHANGED', isOpen: true })
          .catch(() => {});
        port.onDisconnect.addListener(() => {
          sidePanelPorts.delete(tabId);
          chrome.tabs.sendMessage(tabId, { type: 'PANEL_STATE_CHANGED', isOpen: false })
            .catch(() => {});
        });
      }
    });
  }
});

/**
 * 通过 Port 向指定 tab 的 sidepanel 推送数据更新通知
 * @param {number} tabId - 标签页 ID
 */
function notifySidePanels(tabId) {
  const port = sidePanelPorts.get(tabId);
  if (port) {
    try {
      port.postMessage({
        type: 'XHS_DATA_UPDATE',
        data: dataManager.getTabData(tabId),
        tabId,
      });
    } catch (e) {
      sidePanelPorts.delete(tabId);
    }
  }
}

/**
 * 更新扩展图标 badge
 * @param {number} tabId - 标签页 ID
 */
function updateBadge(tabId) {
  const count = dataManager.getBadgeCount(tabId);
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '', tabId });
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR, tabId });
}

// ========== 中转站重构：页面类型识别 ==========

/**
 * 根据 URL 识别小红书页面类型 + 提取上下文
 * 匹配规则按 spec §5 自上而下：先匹配明确路径，最后兜底为不支持
 * @param {string|undefined} url - 标签页 URL
 * @returns {{type: string, context: Object}}
 */
function detectPageType(url) {
  if (!url) return { type: PAGE_TYPE.UNSUPPORTED, context: {} };
  try {
    const u = new URL(url);
    if (!u.hostname.includes('xiaohongshu.com')) {
      return { type: PAGE_TYPE.UNSUPPORTED, context: {} };
    }
    const path = u.pathname;
    // 先匹配"具象页"（笔记详情 / 个人主页），避免被宽松的"搜索/发现"规则截胡
    if (/^\/(explore|discovery\/item)\/[a-zA-Z0-9]+/.test(path)) {
      const noteId = path.split('/').pop() || '';
      return { type: PAGE_TYPE.NOTE_DETAIL, context: { noteId } };
    }
    if (path.startsWith('/user/profile/')) {
      const userId = path.replace('/user/profile/', '').split('/')[0] || '';
      return { type: PAGE_TYPE.PROFILE, context: { userId } };
    }
    // 搜索页：放宽匹配——只要包含 search 关键字 / 含 keyword 查询参数都视为搜索
    // XHS 近期 URL 出现过 /search_result、/search_result/notes、/search 等变体
    const keywordParam = u.searchParams.get('keyword') || '';
    if (path.startsWith('/search_result') || path.startsWith('/search') || keywordParam) {
      let kw = '';
      try { kw = decodeURIComponent(keywordParam); } catch (e) { kw = keywordParam; }
      return { type: PAGE_TYPE.SEARCH, context: { searchKeyword: kw } };
    }
    // 发现页/首页：根路径 / /explore / /explore/ / /explore?xxx 都视为可采本页笔记
    if (path === '/' || path === '/explore' || path === '/explore/' || path.startsWith('/explore?')) {
      return { type: PAGE_TYPE.EMPTY, context: {} };
    }
    return { type: PAGE_TYPE.UNSUPPORTED, context: {} };
  } catch (e) {
    console.warn('[XHS Helper] detectPageType 解析 URL 失败:', e.message);
    return { type: PAGE_TYPE.UNSUPPORTED, context: {} };
  }
}

/**
 * 推送指定 tab 的页面类型变化给 sidepanel + content scripts
 * @param {number} tabId - 标签页 ID
 */
function broadcastPageType(tabId) {
  const info = tabPageType.get(tabId) || { type: PAGE_TYPE.UNSUPPORTED, context: {} };
  const payload = { type: 'PAGE_TYPE_CHANGED', pageType: info.type, context: info.context, tabId };
  // sidepanel 是全局唯一的，不按 tab 隔离：广播给所有 sidepanel port，让 sidepanel 自己跟踪当前活动 tab
  for (const [, port] of sidePanelPorts) {
    try { port.postMessage(payload); } catch (e) { /* port 失效会被 disconnect 清理 */ }
  }
  chrome.tabs.sendMessage(tabId, payload).catch(() => {});
}

/**
 * 更新某 tab 的页面类型缓存（去重，无变化时不广播）
 * @param {number} tabId - 标签页 ID
 * @param {string|undefined} url - 当前 URL
 * @returns {boolean} 是否有变化
 */
function refreshPageType(tabId, url) {
  const next = detectPageType(url);
  const prev = tabPageType.get(tabId);
  const changed = !prev || prev.type !== next.type || prev.context.searchKeyword !== next.context.searchKeyword
    || prev.context.noteId !== next.context.noteId || prev.context.userId !== next.context.userId;
  tabPageType.set(tabId, next);
  if (changed) broadcastPageType(tabId);
  return changed;
}

// ========== 中转站重构：广播 + 入库 ==========

/**
 * 把当前 dataManager 中某 tab 的某用户的笔记摘要回填到 creator raw 上
 * 用于补齐 contentType + recentTitles 两个新增字段
 * @param {Object} creatorRaw - 中转站要入库的 creator 数据
 * @param {number} tabId - 标签页 ID
 */
function enrichCreatorWithRecentNotes(creatorRaw, tabId) {
  if (!creatorRaw) return;
  const uid = creatorRaw.userId || creatorRaw.redId;
  if (!uid) return;
  const tabData = dataManager.getTabData(tabId);
  if (!tabData) return;
  const notes = (tabData.userNotesByUser && tabData.userNotesByUser[uid]) || [];
  if (notes.length === 0) return;

  const recent = notes.slice(0, 20);
  // recentTitles 升级为 [{ title, type, likedCount }] 结构，导出时展示「标题 [图文/视频 · 👍 数]」
  // type: 'video' | 'graphic'（user-notes processor 输出 'image' 视为图文）
  // likedCount: 字符串（小红书原样，可能为 "1.2万" / "1234" / "0"）
  const recentList = recent.map(n => ({
    title: n.displayTitle || '',
    type: n.type === 'video' ? 'video' : 'graphic',
    likedCount: n.likedCount || '0',
  })).filter(it => it.title);
  const videoCount = recentList.filter(it => it.type === 'video').length;
  const imageCount = recentList.length - videoCount;
  let contentType = '';
  if (videoCount > 0 && imageCount === 0) contentType = 'video';
  else if (imageCount > 0 && videoCount === 0) contentType = 'graphic';
  else if (imageCount > 0 && videoCount > 0) contentType = 'mixed';

  if (!creatorRaw.recentTitles || creatorRaw.recentTitles.length === 0) {
    creatorRaw.recentTitles = recentList;
  }
  if (!creatorRaw.contentType) {
    creatorRaw.contentType = contentType;
  }
}

/**
 * 解析某 tab 数据中指定 noteId 对应的笔记元数据
 * 优先用 noteDetailList，回退 noteList，都找不到则返回最小骨架
 * @param {Object|null} tabData - dataManager.getTabData 结果
 * @param {string} noteId - 笔记 ID
 * @returns {Object} 笔记对象（至少含 noteId 字段）
 */
function resolveNoteMeta(tabData, noteId) {
  if (!tabData) return { noteId, title: '(笔记元数据未采到)' };
  const fromDetail = (tabData.noteDetailList || []).find(n => n.noteId === noteId);
  if (fromDetail) return fromDetail;
  const fromList = (tabData.noteList || []).find(n => n.noteId === noteId);
  if (fromList) return fromList;
  return { noteId, title: '(笔记元数据未采到)' };
}

/**
 * 在 ACTIVE_COLLECT 会话期内把 XHS_DATA 同步入中转站
 * 调用前会由 XHS_DATA 分支用 isInActiveCollectSession 守卫
 * @param {number} tabId - 标签页 ID
 * @param {string} apiType - data 类型
 * @param {Object|Object[]} data - parse 后的数据
 */
/** 不让不完整响应以空值覆盖先前采到的正文或图片。 */
function preserveUnavailableDetailFields(note) {
  if (!note?.detailAvailability) return note;
  const result = { ...note };
  if (!note.detailAvailability.description) delete result.desc;
  if (!note.detailAvailability.images) {
    delete result.images;
    if (result.type !== 'video') delete result.mediaUrls;
  }
  return result;
}

/** 区分收到响应与确认正文、图片字段可用。 */
function recordCreatorDetail(session, note) {
  session.detailReceivedIds.add(note.noteId);
  if (note.detailAvailability?.description && note.detailAvailability?.images) {
    session.detailCompleteIds.add(note.noteId);
  } else {
    session.detailCompleteIds.delete(note.noteId);
  }
}

function uncollectedCreatorNotes(notes, session) {
  const seen = new Set(session?.collectedNoteIds);
  return notes.filter(note => {
    if (!note.noteId || seen.has(note.noteId)) return false;
    seen.add(note.noteId);
    return true;
  });
}

function creatorCardSummary(card) {
  if (card?.source !== 'creator-card' || !/^[a-z0-9]{16,32}$/i.test(card.noteId || '')) return null;
  const summary = { noteId: card.noteId, source: 'creator-card' };
  for (const key of ['displayTitle', 'likedCount', 'authorNickname']) {
    if (typeof card[key] === 'string' && card[key].trim()) summary[key] = card[key].trim();
  }
  return summary;
}

function reserveCreatorNotes(tabId, session, notes) {
  const unique = uncollectedCreatorNotes(notes, session);
  const remaining = computeRemainingQuota(session);
  const selected = remaining === null ? unique : unique.slice(0, remaining);
  for (const note of selected) {
    session?.collectedNoteIds.add(note.noteId);
    if (note.source === 'creator-card') session?.creatorCardNoteIds.add(note.noteId);
  }
  reserveSessionAdded(tabId, selected.length);
  return selected;
}

function isCreatorProfileTab(tab, userId) {
  try {
    const url = new URL(tab?.url);
    return !!userId && url.origin === 'https://www.xiaohongshu.com'
      && url.pathname.replace(/\/$/, '') === `/user/profile/${userId}`;
  } catch (e) {
    return false;
  }
}

async function syncToMidStation(tabId, apiType, data, apiUrl) {
  if (!data) return;
  const session = collectSessions.get(tabId);
  const collectedAs = session?.target || null;
  switch (apiType) {
    case 'noteDetailList':
    case 'noteList':
      // comments session 期间，详情/列表数据只用来补充当前评论条目的笔记元信息，
      // 不直接 addBatch（否则会把跟当前笔记无关的其它笔记也入中转站，污染列表）
      if (session?.target === 'comments') {
        await refreshCommentsItemMeta(tabId, collectedAs);
      } else if (Array.isArray(data) && data.length > 0) {
        // note-* 单条笔记语义：feed API 偶尔回多条时只保留当前 noteId 那一条，
        // 避免之前浏览过的笔记被本次 target 的 collectedAs 覆盖成"图片/标题"等错误标签
        // 兜底：没识别到 ctx.noteId 就取 data 最近一条（通常对应当前笔记），不全量入
        const ctxNoteId = tabPageType.get(tabId)?.context?.noteId || null;
        const isSingleNoteTarget = session?.target && session.target.startsWith('note-');
        let payload = isSingleNoteTarget
          ? (ctxNoteId ? data.filter(n => n.noteId === ctxNoteId) : data.slice(-1))
          : data;
        if (session?.target === 'creator-notes' && apiType === 'noteDetailList') {
          payload = payload.filter(n => session.collectedNoteIds.has(n.noteId));
        }
        if (payload.length > 0) {
          // page-notes 场景：按 visibleNoteIds 白名单过滤 + targetCount 截断 + 注入 sortBy + 卡片展示数字
          // 让最终入中转站的笔记与小红书页面 UI 一致，且数量与 UI 输入对齐
          const sortBy = session?.sortBy || null;
          const cardDisplayMap = session?.cardDisplayMap || null;
          let toAdd = payload;
          if (session?.target === 'page-notes') {
            if (Array.isArray(session.visibleNoteIds) && session.visibleNoteIds.length > 0) {
              const allow = new Set(session.visibleNoteIds);
              toAdd = toAdd.filter(n => allow.has(n.noteId));
            }
            const remaining = computeRemainingQuota(session);
            if (remaining !== null) {
              toAdd = toAdd.slice(0, remaining);
            }
          }
          toAdd = toAdd.map(n => {
            const extras = {};
            if (sortBy) extras.sortBy = sortBy;
            if (cardDisplayMap) {
              const display = cardDisplayMap.get(n.noteId);
              if (display) extras.displayValue = display;
            }
            const projected = projectNoteRawByTarget({ ...n, ...extras }, session?.target);
            return session?.target === 'creator-notes' && apiType === 'noteDetailList'
              ? preserveUnavailableDetailFields(projected) : projected;
          });
          if (toAdd.length > 0) {
            if (session?.target === 'page-notes') {
              // 同步预占额度（与 snapshot 路径一致），再走异步 addBatch
              reserveSessionAdded(tabId, toAdd.length);
            }
            await midStation.addBatch('note', toAdd, collectedAs);
            if (session?.target === 'creator-notes' && session.withDetail && apiType === 'noteDetailList') {
              for (const note of toAdd) recordCreatorDetail(session, note);
            }
          }
        }
      }
      break;
    case 'userProfile':
      if (data && (data.userId || data.redId)) {
        enrichCreatorWithRecentNotes(data, tabId);
        await midStation.addItem('creator', data, collectedAs);
      }
      break;
    case 'userNotes':
      if (Array.isArray(data) && data.length > 0) {
        // 启动时先按点击时的卡片顺序完成快照，再接纳同期 API 返回的后续页。
        if (session?.target === 'creator-notes' && session.initializing) {
          session.deferredUserNotes.push({ data, apiUrl });
          break;
        }
        // 首屏快照按点击时的卡片过滤；滚动期间同一博主的分页响应允许新增笔记。
        // 没有 user_id 的响应只接受首屏可见卡片，避免旧页面的数据混入。
        let toAdd = data;
        let responseUserId = null;
        try { responseUserId = new URL(apiUrl, 'https://www.xiaohongshu.com').searchParams.get('user_id'); } catch (e) { /* 无效地址走可见卡片过滤 */ }
        if (responseUserId && session?.creatorUserId && responseUserId !== session.creatorUserId) break;
        if (!responseUserId && Array.isArray(session?.visibleNoteIds) && session.visibleNoteIds.length > 0) {
          const allow = new Set(session.visibleNoteIds);
          toAdd = toAdd.filter(n => allow.has(n.noteId));
        }
        // 已从卡片入库的笔记可补全接口字段，不再占用名额。
        const upgrades = [];
        for (const note of toAdd) {
          if (!session?.creatorCardNoteIds.delete(note.noteId)) continue;
          const patch = Object.fromEntries(Object.entries(note).filter(([, value]) => value !== '' && value != null));
          upgrades.push({ ...patch, source: 'creator-notes' });
        }
        const added = session?.creatorListClosed ? [] : reserveCreatorNotes(tabId, session, toAdd);
        if (added.length || upgrades.length) {
          await midStation.addBatch('note', [
            ...added.map(note => ({ ...note, source: 'creator-notes' })),
            ...upgrades,
          ], collectedAs);
        }
      }
      break;
    case 'comments':
    case 'subComments': {
      // 评论是笔记的从属数据：把所属笔记 + 最新评论合并入中转站为一条 note
      // 弹窗模式下 noteDetailList 可能为空，依次回退到 noteList / 最小骨架
      const ctx = tabPageType.get(tabId)?.context || {};
      const noteId = ctx.noteId;
      if (!noteId) break;
      const tabData = dataManager.getTabData(tabId);
      let comments = tabData?.commentsByNote?.[noteId] || [];
      // 严格按 targetCount 截断，避免页粒度溢出（评论 API 一页 ~10 条，跨页累计常超出用户预期）
      if (session?.targetCount && comments.length > session.targetCount) {
        comments = comments.slice(0, session.targetCount);
      }
      const note = resolveNoteMeta(tabData, noteId);
      // 评论数据的 collectedAs 强制为 'comments'，让列表显示评论标签
      await midStation.addItem('note', { ...note, comments }, collectedAs || 'comments');
      break;
    }
    default:
      break;
  }
  broadcastMidStation();
  updateGlobalBadge();
  // 达成用户期望的 targetCount 后主动停止当前会话（avoid 过冲，2026-05-12 修复 #count-cap）
  maybeStopOnTargetReached(tabId);
}

/**
 * 在 comments session 期间被动收到 noteDetailList / noteList 时调用：
 * 把当前评论条目的笔记元数据用最新 dataManager 内容刷新一次，
 * title 通过 midStation.addItem 的 existing-merge 逻辑自动更新
 * @param {number} tabId - 标签页 ID
 * @param {string|null} collectedAs - 当前 session 的 target 字符串（一般为 'comments'）
 */
async function refreshCommentsItemMeta(tabId, collectedAs) {
  const ctx = tabPageType.get(tabId)?.context || {};
  const noteId = ctx.noteId;
  if (!noteId) return;
  const tabData = dataManager.getTabData(tabId);
  if (!tabData) return;
  const note = resolveNoteMeta(tabData, noteId);
  // 没拿到真实笔记元数据就不刷新（避免用兜底文案覆盖已有真实数据）
  if (!note || !note.title || note.title === '(笔记元数据未采到)') return;
  const session = collectSessions.get(tabId);
  let comments = tabData.commentsByNote?.[noteId] || [];
  if (session?.targetCount && comments.length > session.targetCount) {
    comments = comments.slice(0, session.targetCount);
  }
  await midStation.addItem('note', { ...note, comments }, collectedAs || 'comments');
}

/**
 * 启动一次主动采集会话：登记 target + 立即把 dataManager 已有的相关数据快照入中转站
 * 让用户点采集后立刻能在中转站看到当前可见数据，后续滚动加载的新数据也会入库
 * 如果启动时已达目标数量，则不创建 content 端 task，直接向 sidepanel 广播 'done'（避免按钮卡死）
 * @param {number} tabId - 标签页 ID
 * @param {string} target - ACTIVE_COLLECT 的 target
 * @param {number} [targetCount] - 用户期望的采集数量；0/未传表示不限制
 * @returns {{started: boolean, alreadyReached: boolean}} started=true 时调用方需要给 content 发 ACTIVE_COLLECT
 */
async function startCollectSession(tabId, target, targetCount, extra) {
  const apiTypes = TARGET_TO_API_TYPES[target] || [];
  if (apiTypes.length === 0) return { started: false, alreadyReached: false };
  // 评论类 + 单条笔记按字段裁剪类 target 启动新会话时，先删除中转站里该笔记的旧条目
  // 原因 1：midStation.mergeRaw 对 comments 字段"取大"，会保留上次的全量评论数组，
  //          导致本次 targetCount 截断无法生效（用户输入 23 但仍看到 30）
  // 原因 2：note-images / note-text 切换标签时需要清空冲突字段（图片 vs 正文），
  //          mergeRaw 是浅合并，不删旧条目就清不掉
  const FIELD_RESET_TARGETS = new Set(['comments', 'note-full', 'note-images', 'note-text']);
  if (FIELD_RESET_TARGETS.has(target)) {
    const ctx = tabPageType.get(tabId)?.context || {};
    if (ctx.noteId) {
      try { await midStation.deleteById(`note-${ctx.noteId}`); } catch (e) { /* 不存在就跳过 */ }
    }
  }
  const now = Date.now();
  collectSessions.set(tabId, {
    target,
    apiTypes: new Set(apiTypes),
    targetCount: Number.isFinite(targetCount) && targetCount > 0 ? targetCount : 0,
    startedAt: now,
    expiresAt: now + COLLECT_SESSION_TIMEOUT_MS,
    // 调用方传入的会话级元数据：当前 page-notes 场景下用 sortBy 记录 XHS 筛选项
    sortBy: extra?.sortBy || null,
    // 入库白名单：传入时仅允许这些 noteId 入站，保持与小红书页面 UI 严格一致
    // null/[] 表示不过滤（来自非 page-notes 入口或老版本 content）
    visibleNoteIds: Array.isArray(extra?.visibleNoteIds) ? extra.visibleNoteIds : null,
    // 卡片展示数字映射：noteId → displayValue（如 "2845" / "1.3万"），SW 据此反推 sortBy
    visibleNoteCards: Array.isArray(extra?.visibleNoteCards) ? extra.visibleNoteCards : null,
    // 本次会话已写入中转站的「新条目数」，用于按 targetCount 截断笔记入站
    sessionAddedCount: 0,
    // 博主笔记可在列表结束后继续逐篇采集详情。
    withDetail: !!extra?.withDetail,
    creatorUserId: tabPageType.get(tabId)?.context?.userId || null,
    creatorSessionId: target === 'creator-notes' ? ++creatorSessionSequence : undefined,
    creatorListClosed: false,
    creatorCardNoteIds: new Set(),
    collectedNoteIds: new Set(),
    detailReceivedIds: new Set(),
    detailCompleteIds: new Set(),
    writeFailed: false,
    deferredUserNotes: [],
    initializing: target === 'creator-notes',
    pendingWrites: new Set(),
  });
  const startingSession = collectSessions.get(tabId);
  // creator-notes 场景：给 SSR userNotes 提取（interceptor 默认延迟 500ms）+
  // user_posted API 首次返回留时间，避免点按钮太快导致 dataManager 还没数据
  if (target === 'creator-notes') {
    await new Promise(r => setTimeout(r, 1500));
    while (startingSession.pendingWrites.size) {
      await Promise.all([...startingSession.pendingWrites]);
    }
    if (collectSessions.get(tabId) !== startingSession) {
      return { started: false, alreadyReached: false, error: '采集已停止' };
    }
  }
  // 把 target 作为 collectedAs 传递，让列表标签反映用户的采集动作
  await snapshotExistingDataToMidStation(tabId, apiTypes, target, {
    sortBy: extra?.sortBy || null,
    visibleNoteIds: Array.isArray(extra?.visibleNoteIds) ? extra.visibleNoteIds : null,
    visibleNoteCards: Array.isArray(extra?.visibleNoteCards) ? extra.visibleNoteCards : null,
  });
  if (target === 'creator-notes' && collectSessions.get(tabId) !== startingSession) {
    return { started: false, alreadyReached: false, error: '采集已停止' };
  }
  startingSession.initializing = false;
  for (const response of startingSession.deferredUserNotes) {
    if (collectSessions.get(tabId) !== startingSession) break;
    await syncToMidStation(tabId, 'userNotes', response.data, response.apiUrl);
  }
  startingSession.deferredUserNotes.length = 0;
  if (target === 'creator-notes' && collectSessions.get(tabId) !== startingSession) {
    return { started: false, alreadyReached: false, error: '采集已停止' };
  }
  // 启动时如果已达目标，避免给 content 发 ACTIVE_COLLECT 后再 race STOP_COLLECT，
  // 直接结束会话 + 主动通知 sidepanel '完成'，避免按钮卡在"采集中"
  // page-notes 场景：snapshot 同步预占额度后 reserveSessionAdded 可能已主动 endCollectSession，
  // 此时 collectSessions 已无该 tab → 同样视为 alreadyReached（避免再给 content 发 ACTIVE_COLLECT）
  const session = collectSessions.get(tabId);
  if (!session) {
    broadcastCollectProgress(tabId, { target, stage: 'done', scrolled: 0 });
    return { started: false, alreadyReached: true };
  }
  if (target === 'page-notes' && !session.sessionAddedCount) {
    endCollectSession(tabId);
    return { started: false, alreadyReached: false, error: '尚未捕获当前筛选结果，请等待加载完成后重试' };
  }
  if (session.targetCount && !(target === 'creator-notes' && session.withDetail)) {
    const collected = getCollectedCountForSession(tabId, session);
    if (collected >= session.targetCount) {
      endCollectSession(tabId);
      const progress = { target, stage: 'done', scrolled: 0 };
      if (target === 'creator-notes') progress.message = `博主笔记采集完成，已采集 ${collected} 篇`;
      broadcastCollectProgress(tabId, progress);
      return { started: false, alreadyReached: true };
    }
  }
  return { started: true, alreadyReached: false };
}

/**
 * 从 SW 端主动给所有 sidepanel 广播 COLLECT_PROGRESS（不需要走 content → SW 转发）
 * 用于"启动时已达标"等 content 端 task 未创建的场景，让 sidepanel UI 恢复
 * @param {number} tabId - 触发该进度的 tab ID（带在 _fromTabId 上，sidepanel 用来匹配当前页）
 * @param {{target: string, stage: string, scrolled?: number}} payload - 进度内容
 */
function broadcastCollectProgress(tabId, payload) {
  for (const [, port] of sidePanelPorts) {
    try {
      port.postMessage({
        type: 'COLLECT_PROGRESS',
        ...payload,
        _fromTabId: tabId,
      });
    } catch (e) {
      // port 失效会被 disconnect 清理，这里静默
    }
  }
}

/**
 * 结束某 tab 的主动采集会话
 * @param {number} tabId - 标签页 ID
 */
function endCollectSession(tabId) {
  collectSessions.delete(tabId);
}

/**
 * 读取当前会话对应 target 已采集到的条数
 * 不同 target 对应不同的 dataManager 字段：
 *   - comments → commentsByNote[ctx.noteId].length
 *   - creator-notes → 本次会话已接收的笔记数量
 *   - page-notes → noteList.length
 * 其他 target（note-detail / creator-profile / 各种 note-* 单条采集）无"数量"语义，返回 0
 * @param {number} tabId - 标签页 ID
 * @param {{target: string}} session - 会话对象
 * @returns {number} 当前已采集的条数
 */
function getCollectedCountForSession(tabId, session) {
  if (!session) return 0;
  const tabData = dataManager.getTabData(tabId) || {};
  const ctx = tabPageType.get(tabId)?.context || {};
  switch (session.target) {
    case 'comments':
    case 'note-full': {
      // note-full 与 comments 共用评论 quota：用评论条数对照 targetCount
      // 笔记主体（noteDetailList）一次拦截就拿全，不构成"数量"语义
      const noteId = ctx.noteId;
      if (!noteId) return 0;
      return (tabData.commentsByNote?.[noteId] || []).length;
    }
    case 'creator-notes':
      return session.sessionAddedCount || 0;
    case 'page-notes':
      // 用本次会话实际写入中转站的条数（已经按 targetCount 截断过）作为对照，
      // 而不是 tabData.noteList.length —— 后者会把页面预加载的 30+ 条全算上，
      // 导致用户输入 20 时立刻判定达成 + 中转站超额暂存
      return session.sessionAddedCount || 0;
    default:
      return 0;
  }
}

/**
 * 把 "1.3万" / "9525" / "1,234" / "2.4k" 这种页面文案归一化为数字，方便和 API 字段比对
 * @param {string|number|null|undefined} v
 * @returns {number} 解析失败返回 0
 */
function normalizeStatValue(v) {
  if (v === null || v === undefined) return 0;
  const s = String(v).trim().replace(/,/g, '');
  if (!s) return 0;
  const wan = s.match(/^([\d.]+)\s*万$/);
  if (wan) return Math.round(parseFloat(wan[1]) * 10000);
  const w = s.match(/^([\d.]+)\s*w$/i);
  if (w) return Math.round(parseFloat(w[1]) * 10000);
  const qian = s.match(/^([\d.]+)\s*千$/);
  if (qian) return Math.round(parseFloat(qian[1]) * 1000);
  const k = s.match(/^([\d.]+)\s*k$/i);
  if (k) return Math.round(parseFloat(k[1]) * 1000);
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/**
 * 按"卡片显示数字 vs API 字段"做值比对，反推当前 page sort 维度
 * 思路：每张卡片在小红书 UI 上同一时间只展示一个数字（基于当前 sort）；
 * 把它和 API 返回的 liked/commented/collected_count 一一比对，多数命中的字段即当前 sort
 * @param {Map<string, string>} displayMap - noteId → 卡片上显示的文案
 * @param {Object} tabData - dataManager 当前 tab 数据
 * @returns {string|null} 命中返回 'most_liked' / 'most_commented' / 'most_collected'；命中不足 2 票返回 null
 */
function inferSortByFromDisplay(displayMap, tabData) {
  if (!displayMap || !tabData) return null;
  const list = tabData.noteList || [];
  const counters = { liked: 0, commented: 0, collected: 0 };
  let evaluated = 0;
  for (const note of list) {
    const display = displayMap.get(note.noteId);
    if (!display) continue;
    const dv = normalizeStatValue(display);
    if (dv === 0) continue; // 0 难以唯一区分，跳过
    const stats = note.stats || {};
    const liked = normalizeStatValue(stats.liked || note.likedCount);
    const commented = normalizeStatValue(stats.commented);
    const collected = normalizeStatValue(stats.collected);
    evaluated++;
    if (dv === liked) counters.liked++;
    if (dv === commented) counters.commented++;
    if (dv === collected) counters.collected++;
  }
  if (evaluated < 1) return null;
  const max = Math.max(counters.liked, counters.commented, counters.collected);
  if (max < 1) return null;
  if (counters.commented === max) return 'most_commented';
  if (counters.collected === max) return 'most_collected';
  if (counters.liked === max) return 'most_liked';
  return null;
}

/**
 * 计算 page-notes 会话还允许写入多少条新笔记
 * 已写入数从 session.sessionAddedCount 读；targetCount=0 表示用户未限制
 * @param {Object|undefined} session - 当前 tab 的采集会话
 * @returns {number|null} 剩余配额；null 表示无限制（targetCount 未设置或非 page-notes）
 */
/** quota-aware targets：snapshot/sync 入站前需要按剩余配额截断 + 用 sessionAddedCount 计数 */
const QUOTA_AWARE_TARGETS = new Set(['page-notes', 'creator-notes', 'creator-full']);

function computeRemainingQuota(session) {
  if (!session) return null;
  if (!QUOTA_AWARE_TARGETS.has(session.target)) return null;
  if (!session.targetCount) return null;
  const remaining = session.targetCount - (session.sessionAddedCount || 0);
  return Math.max(0, remaining);
}

/**
 * quota-aware 会话：同步预占额度（在调用 addBatch 之前调用）
 * 用 payload.length 作为预占数，避免 addBatch 异步期间被后续 sync 误判为还有 quota；
 * 实际 added 可能比预占少（dupes 被合并），略偏保守是可接受代价
 * 达到 targetCount 时立即触发 STOP_COLLECT
 * @param {number} tabId - 标签页 ID
 * @param {number} delta - 即将提交给 addBatch 的条数
 */
function reserveSessionAdded(tabId, delta) {
  if (!delta) return;
  const session = collectSessions.get(tabId);
  if (!session || !QUOTA_AWARE_TARGETS.has(session.target)) return;
  session.sessionAddedCount = (session.sessionAddedCount || 0) + delta;
  maybeStopOnTargetReached(tabId);
}

/**
 * 检查当前 tab 是否达成 targetCount，达成则主动通知 content 停止滚动并结束会话
 * 调用时机：每次 syncToMidStation / 快照入库 后
 * 注意：已经写入中转站的多余数据保留（不截断），避免用户对"已显示数据"产生困惑
 * @param {number} tabId - 标签页 ID
 */
function maybeStopOnTargetReached(tabId) {
  const session = collectSessions.get(tabId);
  if (!session || !session.targetCount) return;
  if (session.initializing) return;
  // 博主采集由页面脚本确认已入库数量，再结束任务或转入详情。
  if (session.target === 'creator-notes') return;
  const collected = getCollectedCountForSession(tabId, session);
  if (collected >= session.targetCount) {
    // 通知 content 停止当前任务；active-collector 会在下一轮循环退出并广播 'stopped'
    chrome.tabs.sendMessage(tabId, { type: 'STOP_COLLECT' }).catch(() => {});
    // 立刻清掉会话：之后到达的 XHS_DATA 不再入库，避免过冲
    endCollectSession(tabId);
  }
}

/**
 * 判断当前 tab 是否在采集会话内 + apiType 是否为该会话关注的类型
 * 会话超时会主动清理
 * @param {number} tabId - 标签页 ID
 * @param {string} apiType - 入站 apiType
 * @returns {boolean}
 */
function isInActiveCollectSession(tabId, apiType) {
  const sess = collectSessions.get(tabId);
  if (!sess) return false;
  if (Date.now() > sess.expiresAt) {
    collectSessions.delete(tabId);
    return false;
  }
  return sess.apiTypes.has(apiType);
}

/**
 * 用户点采集时，立即把 dataManager 中已经被动拦截到的相关数据快照入中转站
 * @param {number} tabId - 标签页 ID
 * @param {string[]} apiTypes - 该 target 关注的 apiType 列表
 */
async function snapshotExistingDataToMidStation(tabId, apiTypes, collectedAs, extra) {
  const tabData = dataManager.getTabData(tabId) || {};
  let dirty = false;
  const writes = [];
  const visibleNoteIds = Array.isArray(extra?.visibleNoteIds) && extra.visibleNoteIds.length > 0
    ? extra.visibleNoteIds : null;
  const visibleNoteCards = Array.isArray(extra?.visibleNoteCards) && extra.visibleNoteCards.length > 0
    ? extra.visibleNoteCards : null;
  // 反推 sortBy：把每张卡片展示的数字与 API 的 liked/commented/collected_count 做比对，
  // 多数命中的字段即当前页面 sort。即便 content 端 detectSortBy 没识别出来也能兜底
  const cardDisplayMap = visibleNoteCards ? new Map(visibleNoteCards.map(c => [c.noteId, c.displayValue])) : null;
  const inferredSortBy = cardDisplayMap ? inferSortByFromDisplay(cardDisplayMap, tabData) : null;
  const sortBy = extra?.sortBy && extra.sortBy !== 'general' ? extra.sortBy : (inferredSortBy || extra?.sortBy || null);
  // 把推断结果回写到 session，让后续 syncToMidStation 走同一套结论
  const sess = collectSessions.get(tabId);
  if (sess) {
    sess.sortBy = sortBy;
    sess.cardDisplayMap = cardDisplayMap;
  }
  // comments target 的 noteDetailList/noteList 是辅助数据（用来 resolve 当前笔记元信息），
  // 不应该全量入库（否则会把页面里所有看过的笔记都塞进中转站）
  const isCommentsTarget = collectedAs === 'comments';
  // note-* 系列是"单条笔记"语义（note-detail / note-images / note-text / note-full / note-list），
  // 只能把 ctx.noteId 对应的那一条入库，不能把这个 tab 浏览过的所有笔记都拖进中转站
  // （否则旧条目的 collectedAs 会被 addBatch 合并逻辑覆盖成本次的 target，标签全变成"图片/标题"）
  const ctxNoteId = tabPageType.get(tabId)?.context?.noteId || null;
  for (const apiType of apiTypes) {
    if (apiType === 'noteList' && !isCommentsTarget && Array.isArray(tabData.noteList) && tabData.noteList.length > 0) {
      // page-notes 场景：先按"页面 DOM 可见 noteId"白名单过滤 + 按 DOM 顺序重排，
      // 再按 targetCount 截断、写入 sortBy + 卡片展示数字；保证入中转站的笔记与小红书页面 UI 一致
      let payload;
      if (visibleNoteIds) {
        const byId = new Map(tabData.noteList.map(n => [n.noteId, n]));
        payload = visibleNoteIds.map(id => byId.get(id)).filter(Boolean);
      } else {
        payload = tabData.noteList;
      }
      const session = collectSessions.get(tabId);
      const remaining = computeRemainingQuota(session);
      if (remaining !== null) {
        payload = payload.slice(0, remaining);
      }
      payload = payload.map(n => {
        const extras = {};
        if (sortBy) extras.sortBy = sortBy;
        if (cardDisplayMap) {
          const display = cardDisplayMap.get(n.noteId);
          if (display) extras.displayValue = display;
        }
        return { ...n, ...extras };
      });
      if (payload.length > 0) {
        // 同步预占额度，避免 addBatch 异步期间被后续 sync 误判为还有 quota
        reserveSessionAdded(tabId, payload.length);
        writes.push(midStation.addBatch('note', payload, collectedAs));
        dirty = true;
      }
    } else if (apiType === 'noteDetailList' && !isCommentsTarget && Array.isArray(tabData.noteDetailList) && tabData.noteDetailList.length > 0) {
      // creator-notes withDetail 模式：详情阶段批量打开多条笔记，全部 detail 按 noteId
      // 通过 mid-station 的 mergeRaw 合并到已入站的 creator-notes 条目（补 desc/images）
      // 其他 target：保留原逻辑——优先 ctx.noteId 精确过滤，否则取最近一条
      let relevant;
      if (collectedAs === 'creator-notes') {
        const selected = collectSessions.get(tabId)?.collectedNoteIds;
        relevant = tabData.noteDetailList.filter(n => selected?.has(n.noteId));
      } else if (ctxNoteId) {
        relevant = tabData.noteDetailList.filter(n => n.noteId === ctxNoteId);
      } else {
        relevant = tabData.noteDetailList.slice(-1);
      }
      if (relevant.length > 0) {
        // note-images / note-text 场景按 target 裁剪字段，让条目"专精"对应内容
        const projected = relevant.map(n => collectedAs === 'creator-notes'
          ? preserveUnavailableDetailFields(projectNoteRawByTarget(n, collectedAs))
          : projectNoteRawByTarget(n, collectedAs));
        writes.push(midStation.addBatch('note', projected, collectedAs).then(result => {
          if (collectedAs === 'creator-notes' && sess?.withDetail) {
            for (const note of projected) recordCreatorDetail(sess, note);
          }
          return result;
        }));
        dirty = true;
      }
    } else if (apiType === 'userNotes') {
      const ctx = tabPageType.get(tabId)?.context || {};
      let uid = ctx.userId;
      let notes = uid ? tabData.userNotesByUser?.[uid] : null;
      // Fallback：URL 中 userId 与 user_posted API 的 user_id 参数格式可能不一致，
      // ctx.userId 没匹配时取 userNotesByUser 中第一个非空 key（一般博主页只有当前博主一组）
      if (!Array.isArray(notes) || notes.length === 0) {
        const userKeys = Object.keys(tabData.userNotesByUser || {});
        for (const key of userKeys) {
          const arr = tabData.userNotesByUser[key];
          if (Array.isArray(arr) && arr.length > 0) {
            uid = key;
            notes = arr;
            break;
          }
        }
      }
      if ((collectedAs === 'creator-notes' || collectedAs === 'creator-full') && visibleNoteIds && visibleNoteCards) {
        const byId = new Map((Array.isArray(notes) ? notes : []).map(n => [n.noteId, n]));
        const cardsById = new Map(visibleNoteCards.filter(c => c?.source === 'creator-card').map(c => [c.noteId, c]));
        // 只使用用户点击时页面上的公开卡片摘要；已捕获的接口字段优先。
        notes = visibleNoteIds.map(noteId => {
          const card = cardsById.get(noteId);
          const cached = byId.get(noteId);
          if (!card) return cached;
          const summary = creatorCardSummary(card);
          if (!summary) return cached;
          return cached ? { ...summary, ...cached, source: 'creator-notes' } : summary;
        }).filter(Boolean);
      }
      if (Array.isArray(notes) && notes.length > 0) {
        const session = collectSessions.get(tabId);
        // visibleNoteIds 白名单：与 page-notes 一致，"采当前页面看见的最新笔记"
        // inline-buttons 在点击 creator-notes 时已经把 DOM 可见 noteId 列表传上来了
        if (Array.isArray(visibleNoteIds) && visibleNoteIds.length > 0) {
          const byId = new Map(notes.map(n => [n.noteId, n]));
          notes = visibleNoteIds.map(id => byId.get(id)).filter(Boolean);
        }
        notes = reserveCreatorNotes(tabId, session, notes);
        if (notes.length === 0) {
          continue;
        }
        // 从同 tab 已采的 userProfile 中关联博主昵称
        // user_posted API 不返回作者信息，需要外部补齐
        const profile = (tabData.userProfiles || []).find(p => (p.userId || p.redId) === uid)
          || (tabData.userProfiles || []).slice(-1)[0];
        const authorNickname = profile?.nickname || '';
        // withDetail 模式下，详情阶段触发的 noteDetail 会被拦截到 noteDetailList
        // 这里按 noteId 关联，合并 desc/images/video 等字段（user_posted API 不返回这些）
        const detailMap = new Map();
        (tabData.noteDetailList || []).forEach(d => {
          if (d.noteId) detailMap.set(d.noteId, d);
        });
        writes.push(midStation.addBatch('note', notes.map(n => {
          const detail = detailMap.get(n.noteId);
          // mergeRaw 会再做一次浅合并，但这里优先把详情字段 inline 进去，确保入站即完整
          const detailFields = detail ? preserveUnavailableDetailFields({
            desc: detail.desc || '',
            images: Array.isArray(detail.images) ? detail.images : [],
            video: detail.video || '',
            tags: Array.isArray(detail.tags) ? detail.tags : [],
            ipLocation: detail.ipLocation || '',
            detailAvailability: detail.detailAvailability,
          }) : {};
          return {
            ...n,
            ...detailFields,
            source: n.source || 'creator-notes',
            authorNickname: authorNickname || n.authorNickname || '',
            authorId: uid,
          };
        }), collectedAs));
        dirty = true;
      }
    } else if (apiType === 'userProfile') {
      const profiles = tabData.userProfiles || [];
      if (profiles.length > 0) {
        const lastProfile = profiles[profiles.length - 1];
        enrichCreatorWithRecentNotes(lastProfile, tabId);
        writes.push(midStation.addItem('creator', lastProfile, collectedAs));
        dirty = true;
      }
    } else if (apiType === 'comments') {
      const ctx = tabPageType.get(tabId)?.context || {};
      const noteId = ctx.noteId;
      if (noteId) {
        // 弹窗模式下 noteDetailList 可能为空，依次回退到 noteList / 最小骨架
        let comments = tabData.commentsByNote?.[noteId] || [];
        // 启动时如果已浏览到的评论超出 targetCount，按 targetCount 截断
        const session = collectSessions.get(tabId);
        if (session?.targetCount && comments.length > session.targetCount) {
          comments = comments.slice(0, session.targetCount);
        }
        const note = resolveNoteMeta(tabData, noteId);
        writes.push(midStation.addItem('note', { ...note, comments }, collectedAs || 'comments'));
        dirty = true;
      }
    }
  }
  if (dirty) {
    await Promise.all(writes);
    broadcastMidStation();
    updateGlobalBadge();
  }
}

/**
 * 把当前 tab 缓存的下拉词候选作为一组入中转站
 * 同组 10 个词共用一个 groupId + 采集时间
 * @param {number} tabId - 标签页 ID
 * @returns {Promise<number>} 实际入库条数
 */
async function flushSearchSuggestAsGroup(tabId, sourceKeyword) {
  const cached = pendingSearchSuggest.get(tabId);
  const candidates = cached?.keyword === sourceKeyword ? cached.candidates : [];
  if (candidates.length === 0) return 0;
  const groupId = `g-${Date.now()}`;
  const collectTime = new Date().toISOString();
  // 把候选词归一化为字符串数组并去重
  const keywords = [...new Set(candidates.map(item => {
    if (typeof item === 'string') return item;
    return item?.keyword || item?.text || '';
  }).filter(Boolean))];
  if (keywords.length === 0) return 0;
  // 一组下拉词 = 一条中转站记录（2026-05-11 修订）
  const groupRaw = { keywords, sourceKeyword, groupId, collectTime };
  const result = await midStation.addItem('keyword', groupRaw, 'keyword');
  broadcastMidStation();
  updateGlobalBadge();
  return result.added ? keywords.length : 0;
}

/**
 * 通过 port 通知 sidepanel，并向各小红书页面的 content scripts 发送更新。
 */
function broadcastMidStation() {
  for (const [tabId, port] of sidePanelPorts) {
    try { port.postMessage({ type: 'MID_STATION_UPDATE' }); }
    catch (e) { sidePanelPorts.delete(tabId); }
  }
  chrome.runtime.sendMessage({ type: 'MID_STATION_UPDATE' }).catch(() => {});
  chrome.tabs.query({ url: 'https://www.xiaohongshu.com/*' }, (tabs) => {
    const err = chrome.runtime.lastError;
    if (err) {
      console.warn('[XHS Helper] 查询小红书页面失败:', err.message);
      return;
    }
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        // 标签页可能在查询后关闭，或尚未注入页面脚本。
        chrome.tabs.sendMessage(tab.id, { type: 'MID_STATION_UPDATE' }).catch(() => {});
      }
    }
  });
}

/**
 * 更新全局 badge 数字（基于中转站总条数，不区分 tab）
 */
async function updateGlobalBadge() {
  try {
    const count = await midStation.getCount();
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  } catch (e) {
    console.warn('[XHS Helper] 更新 badge 失败:', e.message);
  }
}

// ========== 消息处理 ==========

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  // 来自 floatball.js：请求打开 Side Panel
  if (msg.type === 'OPEN_SIDE_PANEL') {
    if (tabId) chrome.sidePanel.open({ tabId });
    sendResponse({ ok: true });
    return true;
  }

  // 来自 floatball.js：查询 Side Panel 是否已打开
  if (msg.type === 'GET_PANEL_STATE') {
    sendResponse({ isOpen: tabId ? sidePanelPorts.has(tabId) : false });
    return true;
  }

  // 来自 extractor.js：上报采集到的数据 → 入 DataManager（始终），入 MidStation（仅会话内）
  if (msg.type === 'XHS_DATA' && tabId) {
    dataManager.addData(tabId, msg.apiType, msg.data, msg.apiUrl);
    notifySidePanels(tabId);
    // 被动拦截到的下拉词永远缓存为候选（用户主动「采下拉词」时再 flush 入中转站）
    if ((msg.apiType === 'searchSuggest' || msg.apiType === 'searchSug') && Array.isArray(msg.data)) {
      let keyword = '';
      try { keyword = new URL(msg.apiUrl, msg.pageUrl || sender.tab?.url || 'https://www.xiaohongshu.com/').searchParams.get('keyword')?.trim() || ''; } catch (e) { /* 无法确认请求关键词时不使用缓存 */ }
      pendingSearchSuggest.set(tabId, { keyword, candidates: msg.data });
    }
    // 用 userProfile 拦截到的真实昵称回填到 tabPageType.context.creatorNickname
    // —— 让 sidepanel 顶部状态条显示"@昵称"而不是 userId hash
    // 匹配策略宽松：只要当前 tab 是 profile 页就回填（URL 切换博主时 refreshPageType 会替换
    // 整个 context 自动清掉旧昵称，所以不存在脏数据残留风险）
    if (msg.apiType === 'userProfile' && msg.data && msg.data.nickname) {
      const cur = tabPageType.get(tabId);
      if (cur && cur.type === PAGE_TYPE.PROFILE
          && cur.context.creatorNickname !== msg.data.nickname) {
        cur.context.creatorNickname = msg.data.nickname;
        broadcastPageType(tabId);
      }
    }
    // 中转站重构（2026-05-11）：被动浏览不入中转站，只有主动采集会话内才入
    if (isInActiveCollectSession(tabId, msg.apiType)) {
      const session = collectSessions.get(tabId);
      const write = syncToMidStation(tabId, msg.apiType, msg.data, msg.apiUrl).catch(e => {
        if (session?.target === 'creator-notes') session.writeFailed = true;
        console.warn('[XHS Helper] 同步采集数据失败:', e.message);
      });
      if (session?.target === 'creator-notes') {
        session.pendingWrites.add(write);
        write.then(() => session.pendingWrites.delete(write));
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  // 来自 sidepanel.js：请求中转站全量数据
  if (msg.type === 'GET_MID_STATION') {
    midStation.getAll().then(payload => sendResponse(payload));
    return true;
  }

  // 来自 sidepanel.js：删除中转站单条
  if (msg.type === 'DELETE_MID_STATION_ITEM') {
    midStation.deleteById(msg.id).then(ok => {
      if (ok) { broadcastMidStation(); updateGlobalBadge(); }
      else {
        // cache 里找不到这个 id → 打印当前 cache 内容辅助定位
        midStation.getAll().then(({ items }) => {
          console.warn('[XHS Helper] DELETE 失败 id=' + msg.id + ' · cache 现有 id：',
            items.map(it => it.id));
        });
      }
      sendResponse({ ok });
    });
    return true;
  }

  // 来自 sidepanel.js：批量删除（用于"清空选中"）
  if (msg.type === 'DELETE_MID_STATION_BATCH') {
    midStation.deleteByIds(msg.ids || []).then(count => {
      if (count > 0) { broadcastMidStation(); updateGlobalBadge(); }
      sendResponse({ removed: count });
    });
    return true;
  }

  // 来自 sidepanel.js：清空中转站全部
  if (msg.type === 'CLEAR_MID_STATION') {
    midStation.clearAll().then(() => {
      broadcastMidStation();
      updateGlobalBadge();
      sendResponse({ ok: true });
    });
    return true;
  }

  // 来自 sidepanel.js：撤销删除 / 清空，把保存的 items 副本插回
  if (msg.type === 'RESTORE_MID_STATION_ITEMS') {
    midStation.restoreItems(msg.items || []).then(({ restored }) => {
      if (restored > 0) { broadcastMidStation(); updateGlobalBadge(); }
      sendResponse({ ok: true, restored });
    });
    return true;
  }

  // 页面脚本查询自身 tab；sidepanel 没有 sender.tab，查询当前活动 tab。
  // SW 休眠后重启时 tabPageType 缓存会丢，缓存 miss 时主动 detectPageType 重建
  if (msg.type === 'GET_PAGE_TYPE') {
    const respondForTab = (tab) => {
      const tid = tab?.id;
      if (tid === undefined) {
        sendResponse({ tabId: undefined, pageType: PAGE_TYPE.UNSUPPORTED, context: {} });
        return;
      }
      let info = tabPageType.get(tid);
      if (tab.url) {
        const current = detectPageType(tab.url);
        if (!info || info.type !== current.type
            || info.context.searchKeyword !== current.context.searchKeyword
            || info.context.noteId !== current.context.noteId
            || info.context.userId !== current.context.userId) {
          refreshPageType(tid, tab.url);
          info = tabPageType.get(tid);
        }
      }
      info = info || { type: PAGE_TYPE.UNSUPPORTED, context: {} };
      sendResponse({ tabId: tid, pageType: info.type, context: info.context });
    };
    if (sender.tab?.id !== undefined) {
      respondForTab(sender.tab);
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => respondForTab(tabs[0]));
    }
    return true;
  }

  // 来自 sidepanel/floatball/inline-buttons：用户主动触发采集
  // target: 'note-list' | 'comments' | 'creator-profile' | 'creator-notes' | 'keyword' | 'page-notes' | 'note-detail'
  if (msg.type === 'ACTIVE_COLLECT') {
    (async () => {
      const target = msg.target;
      const tid = msg.tabId || tabId;
      if (tid === undefined) {
        sendResponse({ ok: false, error: '未找到当前页面，请刷新页面后重试' });
        return;
      }
      if (target === 'keyword' && tid !== undefined) {
        let input;
        try {
          input = await chrome.tabs.sendMessage(tid, { type: 'GET_SEARCH_KEYWORD' });
        } catch (e) {
          sendResponse({ ok: false, error: '无法读取搜索框，请刷新页面后重试' });
          return;
        }
        const keyword = typeof input?.keyword === 'string' ? input.keyword.trim() : '';
        if (!keyword) {
          sendResponse({ ok: false, error: '请先在搜索框输入关键词' });
          return;
        }
        if (msg.options?.searchKeyword && msg.options.searchKeyword !== keyword) {
          sendResponse({ ok: false, error: '搜索词已改变，请重新采集下拉词' });
          return;
        }
        const cached = pendingSearchSuggest.get(tid);
        if (!cached) {
          sendResponse({ ok: false, error: '尚未捕获搜索下拉响应，请展开搜索下拉后重试' });
          return;
        }
        if (!cached.keyword) {
          sendResponse({ ok: false, error: '无法确认搜索下拉响应对应的关键词，请重新输入后重试' });
          return;
        }
        if (cached.keyword !== keyword) {
          sendResponse({ ok: false, error: '当前搜索词的下拉候选尚未加载，请展开搜索下拉后重试' });
          return;
        }
        if (!cached.candidates.length) {
          sendResponse({ ok: false, error: '当前搜索词没有可采集的下拉候选，请重新输入后重试' });
          return;
        }
        const added = await flushSearchSuggestAsGroup(tid, keyword);
        sendResponse({ ok: true, added });
        return;
      }
      if (target === 'search-creators') {
        // 仅接受当前搜索页上用户主动选择的可见卡片摘要；不保存链接参数。
        if (!sender.tab?.url || detectPageType(sender.tab.url).type !== PAGE_TYPE.SEARCH) {
          sendResponse({ ok: false, error: '请在小红书搜索用户页采集' });
          return;
        }
        const candidates = Array.isArray(msg.options?.creators) ? msg.options.creators : [];
        const count = parseInt(msg.options?.count, 10);
        const unique = new Map();
        for (const candidate of candidates) {
          if (!candidate || !/^[a-z0-9]{16,32}$/i.test(candidate.userId || '') || unique.has(candidate.userId)) continue;
          const item = { userId: candidate.userId, source: 'search-user-card' };
          for (const key of ['nickname', 'redId', 'fansCount', 'noteCount']) {
            if (typeof candidate[key] === 'string' && candidate[key].trim()) item[key] = candidate[key].trim().slice(0, 200);
          }
          unique.set(item.userId, item);
        }
        let creators = [...unique.values()];
        creators = creators.slice(0, Number.isFinite(count) && count > 0 ? count : 20);
        if (!creators.length) {
          sendResponse({ ok: false, error: '当前没有可采集的用户，请切换到用户分类并等待结果加载' });
          return;
        }
        const session = { target, apiTypes: new Set(), expiresAt: Date.now() + COLLECT_SESSION_TIMEOUT_MS };
        collectSessions.set(tid, session);
        try {
          const result = await midStation.addBatch('creator', creators, 'search-creators');
          broadcastMidStation();
          updateGlobalBadge();
          sendResponse({ ok: true, processed: creators.length, added: result.addedCount });
        } finally {
          if (collectSessions.get(tid) === session) endCollectSession(tid);
        }
        return;
      }
      if (!TARGET_TO_API_TYPES[target]) {
        sendResponse({ ok: false, error: '不支持的采集类型' });
        return;
      }
      if (target === 'page-notes' && (!Array.isArray(msg.options?.visibleNoteIds) || msg.options.visibleNoteIds.length === 0)) {
        // 筛选切换或页面尚未完成渲染时不可回退到历史缓存，否则可能采到上一组结果。
        sendResponse({ ok: false, error: '当前没有可采集的笔记，请等待结果加载或切换到笔记分类' });
        return;
      }
      let alreadyReached = false;
      if (tid !== undefined) {
        // 启动采集会话：登记 target + targetCount + 立即把 dataManager 已有的相关数据快照入中转站
        // 后续会话期内被动拦截到的同 apiType 数据也会自动入库（见 XHS_DATA 分支）
        // targetCount 决定 SW 在数据入库后是否主动停止任务（避免过冲）
        const rawCount = parseInt(msg.options?.count, 10);
        const targetCount = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 0;
        const sortBy = msg.options?.sortBy || null;
        const visibleNoteIds = Array.isArray(msg.options?.visibleNoteIds) ? msg.options.visibleNoteIds : null;
        const visibleNoteCards = Array.isArray(msg.options?.visibleNoteCards) ? msg.options.visibleNoteCards : null;
        // withDetail：creator-notes 走详情阶段（逐个打开笔记拿正文）。
        const withDetail = !!msg.options?.withDetail;
        const result = await startCollectSession(tid, target, targetCount, { sortBy, visibleNoteIds, visibleNoteCards, withDetail });
        if (result.error) {
          sendResponse({ ok: false, error: result.error });
          return;
        }
        alreadyReached = result.alreadyReached;
        // 仅在启动了真正的会话时才给 content 发 ACTIVE_COLLECT
        // （已达标时跳过，避免 content 端 task 启动后又被 race 来的 STOP_COLLECT 误停，
        //  也避免 sidepanel 按钮卡在"采集中"无法恢复）
        if (result.started) {
          const session = collectSessions.get(tid);
          try {
            await chrome.tabs.sendMessage(tid, {
              type: 'ACTIVE_COLLECT',
              target,
              options: { ...msg.options, creatorSessionId: session?.creatorSessionId },
            });
          } catch (e) {
            // 不清理已经接管的后续任务。
            if (collectSessions.get(tid) === session) endCollectSession(tid);
            sendResponse({ ok: false, error: '页面采集脚本不可用，请刷新小红书页面后重试' });
            return;
          }
        }
      }
      sendResponse({ ok: true, alreadyReached });
    })().catch(e => {
      console.warn('[XHS Helper] 启动采集失败:', e.message);
      sendResponse({ ok: false, error: '启动采集失败，请稍后重试' });
    });
    return true;
  }

  // 长列表只渲染当前位置附近的卡片，页面滚动时补收同一博主的新卡片。
  if (msg.type === 'SYNC_CREATOR_NOTE_CARDS') {
    (async () => {
      const session = collectSessions.get(tabId);
      if (session?.target !== 'creator-notes' || session.initializing
          || session.creatorSessionId !== msg.creatorSessionId
          || !isInActiveCollectSession(tabId, 'userNotes')
          || !isCreatorProfileTab(sender.tab, session.creatorUserId)) {
        sendResponse({ ok: false, error: '博主采集会话已结束，请重试' });
        return;
      }
      if (!session.creatorListClosed && !session.writeFailed) {
        const cached = dataManager.getTabData(tabId)?.userNotesByUser?.[session.creatorUserId] || [];
        const byId = new Map(cached.map(note => [note.noteId, note]));
        const cards = Array.isArray(msg.cards) ? msg.cards : [];
        const notes = cards.map(creatorCardSummary).filter(Boolean).map(card => {
          const note = byId.get(card.noteId);
          return note ? { ...card, ...note, source: 'creator-notes' } : card;
        });
        const admitted = reserveCreatorNotes(tabId, session, notes);
        if (msg.finishList) session.creatorListClosed = true;
        if (admitted.length) {
          const write = midStation.addBatch('note', admitted, session.target).catch(e => {
            session.writeFailed = true;
            console.warn('[XHS Helper] 写入博主卡片失败:', e.message);
          });
          session.pendingWrites.add(write);
          write.then(() => {
            session.pendingWrites.delete(write);
            broadcastMidStation();
            updateGlobalBadge();
          });
        }
      }
      while (session.pendingWrites.size) await Promise.all([...session.pendingWrites]);
      if (collectSessions.get(tabId) !== session) {
        sendResponse({ ok: false, error: '博主采集会话已结束，请重试' });
        return;
      }
      if (session.writeFailed) {
        sendResponse({ ok: false, error: '部分笔记写入失败，请重试采集' });
        return;
      }
      sendResponse({ ok: true, noteIds: [...session.collectedNoteIds] });
    })();
    return true;
  }

  // 来自 sidepanel：停止当前主动采集任务
  if (msg.type === 'STOP_COLLECT') {
    const tid = msg.tabId || tabId;
    if (tid !== undefined) {
      // 立即终止入库，不能依赖页面脚本稍后回复终态（页面可能已关闭或扩展已重载）。
      endCollectSession(tid);
      chrome.tabs.sendMessage(tid, { type: 'STOP_COLLECT' }).catch(() => {});
    }
    sendResponse({ ok: true });
    return true;
  }

  // 来自 active-collector.js：采集进度回报，转发给所有 sidepanel port
  if (msg.type === 'COLLECT_PROGRESS') {
    (async () => {
    const fromTabId = sender.tab?.id;
    const session = collectSessions.get(fromTabId);
    if (session && msg.creatorSessionId !== undefined && session.creatorSessionId !== msg.creatorSessionId) {
      sendResponse({ ok: true });
      return;
    }
    let progress = msg;
    if (session?.target === 'creator-notes' && msg.target === session.target && msg.stage === 'done') {
      while (session.pendingWrites.size) await Promise.all([...session.pendingWrites]);
      if (collectSessions.get(fromTabId) !== session) {
        sendResponse({ ok: true });
        return;
      }
      if (session.writeFailed) {
        progress = { ...msg, stage: 'error', message: '部分笔记写入失败，请重试采集' };
      } else if (session.withDetail) {
        const missing = [...session.collectedNoteIds].filter(id => !session.detailReceivedIds.has(id)).length;
        const uncertain = [...session.collectedNoteIds].filter(id => session.detailReceivedIds.has(id) && !session.detailCompleteIds.has(id)).length;
        if (missing || uncertain) {
          const reasons = [];
          if (missing) reasons.push(`${missing} 篇笔记的详情未采集到`);
          if (uncertain) reasons.push(`${uncertain} 篇正文或图片字段无法确认`);
          progress = { ...msg, stage: 'error', message: `有 ${reasons.join('，')}，请重试` };
        }
      }
      if (progress.stage === 'done') {
        const collected = session.collectedNoteIds.size;
        const targetCount = session.targetCount;
        const timedOut = msg.reason === 'list-timeout';
        if (!collected) {
          progress = { ...msg, stage: 'error', message: '未捕获到博主笔记，请确认主页有公开笔记并刷新后重试' };
        } else if (targetCount && collected < targetCount) {
          const reason = timedOut ? '列表滚动已超时' : '未捕获到更多笔记';
          progress = { ...msg, partial: true, message: `已采集 ${collected} / ${targetCount} 篇，${reason}` };
        } else {
          progress = { ...msg, message: `博主笔记采集完成，已采集 ${collected} 篇` };
        }
      }
    }
    if (session && session.target === msg.target) {
      if (Date.now() > session.expiresAt || ['done', 'stopped', 'error'].includes(progress.stage)) {
        endCollectSession(fromTabId);
      } else if (['start', 'scroll', 'detail-start', 'detail-progress', 'detail-skip'].includes(msg.stage)) {
        // 进度只为当前未过期任务续期，不复活已停止或超时的采集。
        session.expiresAt = Date.now() + COLLECT_SESSION_TIMEOUT_MS;
      }
    }
    for (const [tid, port] of sidePanelPorts) {
      try {
        port.postMessage({ ...progress, _fromTabId: fromTabId });
      } catch (e) {
        sidePanelPorts.delete(tid);
      }
    }
    sendResponse({ ok: true });
    })();
    return true;
  }

  // 来自 save-manager.js：下载图片并返回 base64（绕过 CORS 限制）
  if (msg.type === 'DOWNLOAD_IMAGE') {
    handleDownloadImage(msg.url, sendResponse);
    return true;
  }

  // 来自 inline-buttons.js（A1/A2 单图/单视频下载按钮）：
  // 直接调用 chrome.downloads.download 把媒体文件保存到本地（不走 base64 中转）
  if (msg.type === 'DOWNLOAD_MEDIA') {
    handleDownloadMedia(msg.url, msg.kind, sendResponse);
    return true;
  }

  // 来自 sidepanel.js：请求获取当前 tab 的数据 → 从 DataManager 读取
  if (msg.type === 'GET_TAB_DATA') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tid = tabs[0]?.id;
      sendResponse({ data: dataManager.getTabData(tid), tabId: tid });
    });
    return true;
  }

  // 来自 sidepanel.js：删除单条数据 → 交给 DataManager
  if (msg.type === 'DELETE_NOTE') {
    const tid = msg.tabId || sender.tab?.id;
    if (tid) {
      dataManager.deleteItem(tid, msg.noteId, msg.source);
      updateBadge(tid);
      notifySidePanels(tid);
    }
    sendResponse({ ok: true });
    return true;
  }

  // 来自 sidepanel.js：清除当前 tab 的全部数据 → 交给 DataManager
  if (msg.type === 'CLEAR_TAB_DATA') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tid = tabs[0]?.id;
      if (tid) {
        dataManager.clearTab(tid);
        chrome.action.setBadgeText({ text: '', tabId: tid });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  // 来自 extractor.js：URL 变化时清理数据 → 交给 DataManager
  if (msg.type === 'URL_CHANGED' && tabId) {
    if (msg.clearActiveNoteId) dataManager.clearActiveNoteId(tabId);
    if (msg.clearNoteList) dataManager.clearNoteList(tabId);
    notifySidePanels(tabId);
    sendResponse({ ok: true });
    return true;
  }
});

// ========== 工具函数 ==========

/** 笔记 raw 的"基础元数据"字段——所有 target 都保留 */
const NOTE_RAW_META_FIELDS = [
  'noteId', 'url', 'type', 'title', 'cover',
  'author', 'authorId', 'authorNickname',
  'stats', 'time', 'lastUpdateTime', 'ipLocation',
  'source', 'sortBy', 'displayValue',
];

/**
 * 按主动采集 target 裁剪笔记 raw 字段，让"图片 / 文案"两类按钮的条目"专精"对应内容
 *   - note-images → 保留媒体字段（images / video / mediaUrls）+ 基础元数据；丢弃 desc / tags
 *   - note-text   → 保留文本字段（desc / tags）+ 基础元数据；丢弃 images / video / mediaUrls
 *   - 其他（note-full / comments / page-notes / 默认）→ 不裁剪
 * 配合 startCollectSession 的 deleteById 使用——切换标签时旧条目会先删除，
 * 这样 mergeRaw 不会把旧字段保留下来
 * @param {Object} raw - 完整笔记 raw（NoteDetailProcessor.parse 的输出）
 * @param {string|null} target - ACTIVE_COLLECT 的 target
 * @returns {Object} 裁剪后的 raw
 */
function projectNoteRawByTarget(raw, target) {
  if (!raw || typeof raw !== 'object') return raw;
  if (target !== 'note-images' && target !== 'note-text') return raw;
  const base = {};
  for (const k of NOTE_RAW_META_FIELDS) {
    if (raw[k] !== undefined) base[k] = raw[k];
  }
  if (target === 'note-images') {
    return {
      ...base,
      images: Array.isArray(raw.images) ? raw.images : [],
      video: raw.video || '',
      mediaUrls: Array.isArray(raw.mediaUrls) ? raw.mediaUrls : [],
    };
  }
  // target === 'note-text'
  return {
    ...base,
    desc: raw.desc || '',
    tags: Array.isArray(raw.tags) ? raw.tags : [],
  };
}

/**
 * 通过 Service Worker fetch 下载图片并转为 base64
 * @param {string} url - 图片 URL
 * @param {Function} sendResponse - 响应回调
 */
function handleDownloadImage(url, sendResponse) {
  fetch(url)
    .then(r => r.blob())
    .then(blob => {
      const reader = new FileReader();
      reader.onload = () => sendResponse({ data: reader.result, mimeType: blob.type });
      reader.readAsDataURL(blob);
    })
    .catch(err => {
      console.warn('[XHS Helper] 图片下载失败:', url, err.message);
      sendResponse({ error: err.message });
    });
}

/**
 * 从 URL 路径里提取扩展名；解析失败或后缀异常时返回 fallback
 * 小红书部分图片 URL 形如 `.../!nd_dft_wlteh_jpg_3`，没有标准 `.jpg` 后缀，需走 fallback
 * @param {string} url
 * @param {string} fallback - 默认扩展名（不带点）
 * @returns {string}
 */
function extractExtFromUrl(url, fallback) {
  try {
    const u = new URL(url, 'https://www.xiaohongshu.com');
    const m = /\.([a-zA-Z0-9]{2,5})$/.exec(u.pathname);
    if (m) return m[1].toLowerCase();
  } catch (e) { /* URL 异常走 fallback */ }
  return fallback;
}

/**
 * 调用 chrome.downloads.download 把媒体文件直接保存到本地下载目录
 * 文件名格式：xhs-helper/{kind}_{timestamp}_{random4}.{ext}
 * @param {string} url - 媒体 URL（图片或视频）
 * @param {'image'|'video'} kind
 * @param {Function} sendResponse - 响应回调 → { ok: true } | { ok: false, error }
 */
function handleDownloadMedia(url, kind, sendResponse) {
  if (!url || typeof url !== 'string') {
    sendResponse({ ok: false, error: '无效的媒体 URL' });
    return;
  }
  const isVideo = kind === 'video';
  const ext = extractExtFromUrl(url, isVideo ? 'mp4' : 'jpg');
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 6);
  const filename = `xhs-helper/${isVideo ? 'video' : 'image'}_${ts}_${rand}.${ext}`;
  try {
    chrome.downloads.download({ url, filename, saveAs: false }, (downloadId) => {
      const err = chrome.runtime.lastError;
      if (err || typeof downloadId !== 'number') {
        const msg = err?.message || '下载未启动';
        console.warn('[XHS Helper] DOWNLOAD_MEDIA 失败:', url, msg);
        sendResponse({ ok: false, error: msg });
        return;
      }
      sendResponse({ ok: true, downloadId });
    });
  } catch (e) {
    console.warn('[XHS Helper] DOWNLOAD_MEDIA 调用抛异常:', e.message);
    sendResponse({ ok: false, error: e.message });
  }
}

// ========== 生命周期 ==========

// Tab 关闭时清理数据
chrome.tabs.onRemoved.addListener((tabId) => {
  dataManager.onTabRemoved(tabId);
  tabPageType.delete(tabId);
  pendingSearchSuggest.delete(tabId);
  collectSessions.delete(tabId);
});

// 标签页切换 → 重算页面类型
chrome.tabs.onActivated.addListener((info) => {
  chrome.tabs.get(info.tabId).then(tab => refreshPageType(info.tabId, tab.url)).catch(() => {});
});

// 标签页 URL 变化 → 重算页面类型
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    refreshPageType(tabId, changeInfo.url || tab.url);
  }
});

// Service Worker 启动时恢复数据 + 初始化环境状态
dataManager.restore();
midStation.getAll().then(() => updateGlobalBadge()).catch(() => {});
console.log('[XHS Helper] Background service worker started');
