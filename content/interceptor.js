/**
 * XHS Network Interceptor
 * 职责：拦截小红书页面的 fetch/XHR 请求，捕获 API 响应数据；
 *       提取 Vue SSR 初始状态（__INITIAL_STATE__）中的用户资料和笔记列表
 * 运行环境：Content Script (MAIN world)，通过 manifest.json 的 world: "MAIN" 注入
 * 下游：extractor.js (通过 window.postMessage 发送拦截到的数据)
 */

/**
 * API 端点匹配规则表
 * key 为数据类型标识，value 为对应的 URL 正则
 * @type {Object.<string, RegExp>}
 */
const API_PATTERNS = {
  noteDetailList: /\/api\/sns\/web\/v1\/feed/,
  comments: /\/api\/sns\/web\/v2\/comment\/page/,
  subComments: /\/api\/sns\/web\/v2\/comment\/sub\/page/,
  userProfile: /\/api\/sns\/web\/v1\/user\/otherinfo/,
  userNotes: /\/api\/sns\/web\/v1\/user_posted/,
  noteList: /\/api\/sns\/web\/(?:v[12]\/search\/notes|v1\/homefeed)/,
  searchSuggest: /\/api\/sns\/web\/v1\/search\/recommend/,
  searchSug: /\/api\/sns\/web\/v1\/sug/,
};

// ========== 常量 ==========

/** SSR 数据提取延迟（毫秒），等待 Vue hydration 完成 */
const SSR_EXTRACT_DELAY = 500;
/** SPA 路由变化后 SSR 数据重新提取延迟（毫秒） */
const SSR_ROUTE_CHANGE_DELAY = 1000;

// ========== API 匹配与广播 ==========

// MAIN 和 ISOLATED 两组 document_start 脚本的执行顺序不能保证。
// 暂存当前页面首屏数据，供 extractor 注册监听后补收。
const initialStateMessages = new Map();

/**
 * 根据 URL 匹配 API 类型
 * @param {string} url - 请求 URL
 * @returns {string|null} 匹配到的 API 类型标识，未匹配返回 null
 */
function matchPattern(url) {
  for (const [key, pattern] of Object.entries(API_PATTERNS)) {
    if (pattern.test(url)) return key;
  }
  return null;
}

/**
 * 通过 postMessage 广播拦截到的 API 数据给 extractor.js
 * @param {string} apiType - API 类型标识（如 'noteDetailList', 'comments'）
 * @param {string} url - 原始请求 URL
 * @param {Object} data - API 响应的 JSON 数据
 */
function broadcastData(apiType, url, data) {
  const message = {
    source: 'xhs-interceptor',
    type: 'API_INTERCEPTED',
    payload: { apiType, url, data, timestamp: Date.now() }
  };
  if (url.startsWith('ssr://')) initialStateMessages.set(apiType, { pageUrl: location.href, message });
  window.postMessage(message, window.location.origin);
}

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (event.data?.source !== 'xhs-extractor' || event.data?.type !== 'EXTRACTOR_READY') return;
  for (const { pageUrl, message } of initialStateMessages.values()) {
    if (pageUrl === location.href) window.postMessage(message, window.location.origin);
  }
});

// ========== Fetch 拦截 ==========

/** 保存原始 fetch 引用 */
const originalFetch = window.fetch;

/**
 * 拦截 window.fetch，仅对匹配小红书 API 的请求进行处理
 * 非 API 请求直接透传原始 fetch
 *
 * 注意：Chrome DevTools 会在所有 fetch 调用的错误堆栈中显示本文件，
 * 这是因为 window.fetch 被替换后 V8 引擎的堆栈追踪行为，无法避免。
 * 那些 ERR_CONNECTION_REFUSED / ERR_FAILED 错误来自小红书页面自身的
 * 反调试探测（如 127.0.0.1:9222、chrome-extension://invalid/），与本插件无关。
 */
window.fetch = function(...args) {
  const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
  const apiType = matchPattern(url);

  // 非 API 请求直接透传
  if (!apiType) {
    return originalFetch.apply(this, args);
  }

  // 仅对匹配的 API 请求进行拦截处理
  return originalFetch.apply(this, args).then(response => {
    try {
      const cloned = response.clone();
      cloned.json().then(data => {
        broadcastData(apiType, url, data);
      }).catch(() => { /* 非 JSON 响应，忽略 */ });
    } catch (e) {
      console.warn('[XHS Helper] fetch 拦截处理失败:', url, e.message);
    }
    return response;
  });
};

// ========== XMLHttpRequest 拦截 ==========

/** 保存原始 XHR 方法引用 */
const origOpen = XMLHttpRequest.prototype.open;
const origSend = XMLHttpRequest.prototype.send;

/**
 * 拦截 XHR.open，记录请求 URL 和匹配到的 API 类型到实例上
 */
XMLHttpRequest.prototype.open = function(method, url, ...rest) {
  this._xhsUrl = url;
  this._xhsType = matchPattern(url);
  return origOpen.call(this, method, url, ...rest);
};

/**
 * 拦截 XHR.send，对匹配的请求在 load 事件中解析响应并广播
 */
XMLHttpRequest.prototype.send = function(...args) {
  if (this._xhsType) {
    this.addEventListener('load', function() {
      try {
        broadcastData(this._xhsType, this._xhsUrl, JSON.parse(this.responseText));
      } catch (e) {
        console.warn('[XHS Helper] XHR 响应解析失败:', e.message);
      }
    });
  }
  return origSend.apply(this, args);
};

// ========== Vue SSR 数据提取工具函数 ==========

/**
 * 从 Vue reactive proxy 中安全提取原始值
 * Vue 3 的 ref/reactive 对象无法直接 JSON.stringify，
 * 需要通过 __v_raw 或 _rawValue 来解包
 * @param {any} obj - 可能被 Vue ref/reactive 包装的值
 * @returns {any} 解包后的原始值
 * @example
 *   unref({ __v_isRef: true, _rawValue: 'hello' }) // => 'hello'
 *   unref('plain') // => 'plain'
 */
function unref(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (obj.__v_isRef) return obj._rawValue !== undefined ? obj._rawValue : obj._value;
  if (obj.__v_raw) return obj.__v_raw;
  return obj;
}

/**
 * 安全读取对象属性，防止 Vue reactive proxy 的 get trap 抛异常
 * @param {Object|null|undefined} obj - 目标对象
 * @param {string} key - 属性名
 * @returns {any} 属性值，读取失败返回 undefined
 */
function safeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch(e) { return undefined; }
}

// ========== SSR 用户资料提取 ==========

/**
 * 从 Vue SSR 的 __INITIAL_STATE__ 中手动提取用户资料
 * 逐字段读取以绕过 reactive proxy 的序列化问题（JSON.stringify 会丢失数据）
 * 兼容 camelCase 和 snake_case 两种字段命名风格
 * @param {Object} userPageData - Vue ref 包装的 user.userPageData 对象
 * @returns {{ data: Object }|null} 标准化的 API 响应格式，提取失败返回 null
 */
function extractUserProfile(userPageData) {
  var raw = unref(userPageData);
  if (!raw) return null;
  var info = unref(raw.basicInfo) || unref(raw.basic_info) || raw;
  var interactions = unref(raw.interactions) || [];
  var tags = unref(raw.tags) || [];
  var extraInfo = unref(raw.extraInfo) || unref(raw.extra_info) || {};

  // HACK: 笔记数字段在不同版本的 SSR 数据中位置不一致，
  // 需要依次尝试 tabPublic.count、遍历所有 tab/note 相关 key、basicInfo.note_count
  var tabPublic = unref(raw.tabPublic) || unref(raw.tab_public);
  var noteCount = 0;
  if (tabPublic) {
    noteCount = safeGet(tabPublic, 'count') || 0;
  }
  if (!noteCount) {
    try {
      var keys = Object.keys(raw);
      for (var k = 0; k < keys.length; k++) {
        if (keys[k].toLowerCase().indexOf('tab') !== -1 || keys[k].toLowerCase().indexOf('note') !== -1) {
          var val = unref(raw[keys[k]]);
          if (val && typeof val === 'object' && val.count !== undefined) {
            noteCount = val.count;
            break;
          }
          if (typeof val === 'number' && val > 0) {
            noteCount = val;
            break;
          }
        }
      }
    } catch(e) {
      console.warn('[XHS Helper] 遍历 SSR 笔记数字段失败:', e.message);
    }
  }
  if (!noteCount) {
    noteCount = safeGet(info, 'note_count') || safeGet(info, 'noteCount') || 0;
  }
  return {
    data: {
      basic_info: {
        user_id: safeGet(info, 'user_id') || safeGet(info, 'userId') || '',
        nickname: safeGet(info, 'nickname') || '',
        imageb: safeGet(info, 'imageb') || safeGet(info, 'avatar') || safeGet(info, 'image') || '',
        desc: safeGet(info, 'desc') || '',
        gender: safeGet(info, 'gender'),
        ip_location: safeGet(info, 'ip_location') || safeGet(info, 'ipLocation') || '',
        red_id: safeGet(info, 'red_id') || safeGet(info, 'redId') || '',
        note_count: noteCount,
        is_official_verified: safeGet(info, 'is_official_verified') || safeGet(info, 'isOfficialVerified') || false,
        official_verified_desc: safeGet(info, 'official_verified_desc') || safeGet(info, 'officialVerifiedDesc') || '',
      },
      interactions: Array.isArray(interactions) ? interactions.map(function(item) {
        var it = unref(item);
        return { name: safeGet(it, 'name') || '', count: safeGet(it, 'count') || '0', type: safeGet(it, 'type') || '' };
      }) : [],
      tags: Array.isArray(tags) ? tags.map(function(t) {
        var ut = unref(t);
        return typeof ut === 'string' ? { name: ut, tagType: '' } : { name: safeGet(ut, 'name') || '', tagType: safeGet(ut, 'tagType') || safeGet(ut, 'tag_type') || '' };
      }) : [],
      extra_info: {
        fstatus: safeGet(extraInfo, 'fstatus') || '',
        blockType: safeGet(extraInfo, 'blockType') || safeGet(extraInfo, 'block_type') || '',
      },
    }
  };
}

// ========== SSR 用户笔记列表提取 ==========

/**
 * 从 Vue SSR 的 __INITIAL_STATE__ 中提取用户笔记列表
 * SSR 中笔记是二维数组结构（按分页分组），需要展平
 * @param {Object} notesRef - Vue ref 包装的 user.notes 对象
 * @returns {Object[]|null} 扁平化的笔记对象数组，无数据返回 null
 */
function extractUserNotes(notesRef) {
  var raw = unref(notesRef);
  if (!raw || !Array.isArray(raw)) return null;
  var all = [];
  for (var i = 0; i < raw.length; i++) {
    var subArr = unref(raw[i]);
    if (!Array.isArray(subArr)) continue;
    for (var j = 0; j < subArr.length; j++) {
      var item = unref(subArr[j]);
      if (!item) continue;
      var card = unref(item.noteCard) || item;
      var cover = unref(card.cover);
      var interactInfo = unref(card.interactInfo) || unref(card.interact_info);
      all.push({
        id: safeGet(item, 'id') || '',
        noteCard: {
          noteId: safeGet(card, 'noteId') || safeGet(card, 'note_id') || '',
          type: safeGet(card, 'type') || 'image',
          displayTitle: safeGet(card, 'displayTitle') || safeGet(card, 'display_title') || '',
          cover: {
            urlDefault: safeGet(cover, 'urlDefault') || safeGet(cover, 'url_default') || '',
            urlPre: safeGet(cover, 'urlPre') || safeGet(cover, 'url_pre') || '',
            url: safeGet(cover, 'url') || '',
          },
          interactInfo: {
            likedCount: safeGet(interactInfo, 'likedCount') || safeGet(interactInfo, 'liked_count') || '0',
          },
        },
      });
    }
  }
  return all;
}

// ========== SSR 初始数据提取主流程 ==========

/** 上次提取 SSR 数据的 URL，避免同一 URL 重复提取 */
let lastSsrUrl = '';

/**
 * 从 window.__INITIAL_STATE__（Vue SSR 注入的初始数据）中提取用户资料和笔记列表
 * 校验 SSR 数据中的用户 ID 与当前 URL 是否匹配，防止 SPA 路由切换后数据错位
 */
function extractInitialState() {
  try {
    const currentUrl = location.href;
    if (lastSsrUrl === currentUrl) return;

    const state = window.__INITIAL_STATE__;
    if (!state) return;

    lastSsrUrl = currentUrl;

    // 提取用户主页资料
    const profileData = extractUserProfile(state.user?.userPageData);
    if (profileData && profileData.data.basic_info.nickname) {
      // 校验 SSR 用户 ID 与 URL 中的用户 ID 是否一致，防止路由切换后数据错位
      const urlUserMatch = currentUrl.match(/\/user\/profile\/([a-zA-Z0-9]+)/);
      const ssrUserId = profileData.data.basic_info.user_id;
      if (urlUserMatch && ssrUserId && urlUserMatch[1] !== ssrUserId) {
        console.warn('[XHS Helper] SSR 用户数据与 URL 不匹配，丢弃');
        return;
      }
      // 补充笔记数：从 SSR notes 数组或 DOM 获取
      if (!profileData.data.basic_info.note_count) {
        var notesArr = state.user?.notes;
        var notesRaw = unref(notesArr);
        if (notesRaw && Array.isArray(notesRaw)) {
          var total = 0;
          for (var ni = 0; ni < notesRaw.length; ni++) {
            var sub = unref(notesRaw[ni]);
            if (Array.isArray(sub)) total += sub.length;
          }
          if (total > 0) profileData.data.basic_info.note_count = total;
        }
        // 从 DOM 获取笔记数（比 SSR 数组更准确，因为 SSR 只包含首屏数据）
        if (!profileData.data.basic_info.note_count) {
          try {
            var tabEl = document.querySelector('.user-tab .count, .tab-anchor .count, [class*="tab"] [class*="count"]');
            if (tabEl) {
              var num = parseInt(tabEl.textContent, 10);
              if (num > 0) profileData.data.basic_info.note_count = num;
            }
          } catch(e) {
            console.warn('[XHS Helper] DOM 获取笔记数失败:', e.message);
          }
        }
      }
      broadcastData('userProfile', 'ssr://__INITIAL_STATE__/user', profileData);
    }

    // 提取用户笔记列表
    const notesList = extractUserNotes(state.user?.notes);
    if (notesList && notesList.length > 0) {
      broadcastData('userNotes', 'ssr://__INITIAL_STATE__/userNotes', {
        data: { notes: notesList }
      });
    }

    // 提取首页 feed 笔记列表（SSR 数据是 Vue ref，需要通过 _rawValue 解包）
    const feedsRef = state.feed?.feeds;
    if (feedsRef) {
      const feedsRaw = unref(feedsRef);
      // feedsRaw 可能是 { _rawValue: [...] } 结构
      const feedItems = feedsRaw?._rawValue || feedsRaw;
      if (Array.isArray(feedItems) && feedItems.length > 0) {
        // 直接广播原始数组，NoteListProcessor.parse() 已兼容 camelCase SSR 格式
        broadcastData('noteList', 'ssr://__INITIAL_STATE__/feed', feedItems);
        console.log(`[XHS Helper] SSR 首页 feed 提取: ${feedItems.length} 条`);
      }
    }

    console.log('[XHS Helper] __INITIAL_STATE__ 提取完成');
  } catch (e) {
    console.warn('[XHS Helper] 提取 __INITIAL_STATE__ 失败:', e);
  }
}

// ========== 生命周期 ==========

// SSR 的赋值可能在 DOMContentLoaded 之前被 hydration 清除。仅在属性尚不存在时
// 暂时观察首次赋值；写入后立刻恢复普通数据属性，避免长期改变页面对象行为。
let initialStateSetter = null;
if (!Object.prototype.hasOwnProperty.call(window, '__INITIAL_STATE__')) {
  initialStateSetter = function(value) {
    if (value === undefined) return;
    Object.defineProperty(window, '__INITIAL_STATE__', {
      value, writable: true, enumerable: true, configurable: true,
    });
    extractInitialState();
  };
  try {
    Object.defineProperty(window, '__INITIAL_STATE__', {
      configurable: true, enumerable: true,
      get() { return undefined; }, set: initialStateSetter,
    });
  } catch (e) {
    initialStateSetter = null;
  }
}

function stopWatchingInitialState() {
  const descriptor = Object.getOwnPropertyDescriptor(window, '__INITIAL_STATE__');
  if (initialStateSetter && descriptor?.set === initialStateSetter) {
    delete window.__INITIAL_STATE__;
  }
  initialStateSetter = null;
}

// DOMContentLoaded 时先同步提取：XHS hydration 可能很快清掉 __INITIAL_STATE__，
// 延迟到 500ms 才读取会丢失首屏 feed。延时调用仅作为状态尚未就绪时的兜底。
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    extractInitialState();
    stopWatchingInitialState();
    setTimeout(extractInitialState, SSR_EXTRACT_DELAY);
  });
} else {
  extractInitialState();
  stopWatchingInitialState();
  setTimeout(extractInitialState, SSR_EXTRACT_DELAY);
}

// 监听 SPA 路由变化（小红书为 SPA 架构），路由切换后重新提取 SSR 数据
let lastUrl = location.href;
const routeObserver = new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    setTimeout(extractInitialState, SSR_ROUTE_CHANGE_DELAY);
  }
});
routeObserver.observe(document.documentElement, { childList: true, subtree: false });

console.log('[XHS Helper] 拦截器已注入页面主世界');
