/**
 * DataManager — 统一数据管理模块
 * 职责：所有采集数据的累积、去重、存储、读取、删除的唯一入口
 * 运行环境：Service Worker（通过 importScripts 或 manifest 加载）
 *
 * 设计原则：
 *   - 单一数据源：所有数据操作必须通过 DataManager，不允许外部直接修改 tabDataMap
 *   - 按 tabId 隔离：每个标签页的数据独立存储
 *   - 持久化：数据自动同步到 chrome.storage.session，SW 重启后可恢复
 *
 * 数据结构（每个 tab）：
 *   noteDetailList   - 笔记详情数组（按 noteId 去重累积）
 *   noteList         - 笔记列表数组（搜索结果 + 首页 feed，按 noteId 去重累积）
 *   commentsByNote   - 评论（按 noteId 分组，组内按 commentId 去重累积）
 *   userProfiles     - 用户资料数组（按 userId 去重累积）
 *   userNotesByUser  - 用户笔记（按 userId 分组，组内按 noteId 去重累积）
 *   searchSuggest    - 搜索下拉词（每次替换）
 *   activeNoteId     - 当前查看的笔记 ID（单值）
 */

class DataManager {
  constructor() {
    /**
     * 按 tabId 隔离的数据存储
     * @type {Object.<number, Object>}
     */
    this.store = {};
  }

  // ==================== 数据写入 ====================

  /**
   * 处理一条采集数据，根据 apiType 执行对应的累积策略
   * @param {number} tabId - 标签页 ID
   * @param {string} apiType - 数据类型标识
   * @param {Object|Object[]} data - Processor parse 后的数据
   * @param {string} [apiUrl] - 原始请求 URL（userNotes 需要从中提取 userId）
   */
  addData(tabId, apiType, data, apiUrl) {
    if (!this.store[tabId]) {
      this.store[tabId] = this._createEmptyTab();
    }
    const tab = this.store[tabId];

    switch (apiType) {
      case 'noteDetailList':
        this._addNoteDetailList(tab, data);
        break;
      case 'noteList':
        this._addNoteList(tab, data);
        break;
      case 'comments':
        this._addComments(tab, data, apiUrl);
        break;
      case 'subComments':
        this._addSubComments(tab, data);
        break;
      case 'userProfile':
        this._addUserProfile(tab, data);
        break;
      case 'userNotes':
        this._addUserNotes(tab, data, apiUrl);
        break;
      case 'searchSuggest':
      case 'searchSug':
        tab.searchSuggest = data;
        break;
      default:
        tab[apiType] = data;
        break;
    }

    this._persist(tabId);
  }

  // ==================== 数据读取 ====================

  /**
   * 获取指定 tab 的全部数据
   * @param {number} tabId - 标签页 ID
   * @returns {Object|null} tab 数据快照
   */
  getTabData(tabId) {
    return this.store[tabId] || null;
  }

  /**
   * 获取 badge 计数（详情笔记 + 用户资料）
   * @param {number} tabId - 标签页 ID
   * @returns {number} 总数
   */
  getBadgeCount(tabId) {
    const tab = this.store[tabId];
    if (!tab) return 0;
    const detailCount = tab.noteDetailList?.length || 0;
    const profileCount = tab.userProfiles?.length || 0;
    return detailCount + profileCount;
  }

  // ==================== 数据删除 ====================

  /**
   * 删除单条数据（笔记/账号），自动级联删除关联数据
   * @param {number} tabId - 标签页 ID
   * @param {string} noteId - 数据 ID（笔记 noteId 或账号 userId）
   * @param {string} source - 数据来源（'detail' | 'list' | 'account'）
   */
  deleteItem(tabId, noteId, source) {
    const tab = this.store[tabId];
    if (!tab) return;

    if (source === 'detail') {
      tab.noteDetailList = (tab.noteDetailList || []).filter(n => n.noteId !== noteId);
      // 级联删除关联评论
      if (tab.commentsByNote) delete tab.commentsByNote[noteId];
    } else if (source === 'list') {
      tab.noteList = (tab.noteList || []).filter(n => n.noteId !== noteId);
    } else if (source === 'account') {
      tab.userProfiles = (tab.userProfiles || []).filter(p => (p.userId || p.redId) !== noteId);
      // 级联删除该用户的笔记列表
      if (tab.userNotesByUser) delete tab.userNotesByUser[noteId];
    }

    this._persist(tabId);
  }

  /**
   * 清除指定 tab 的全部数据
   * @param {number} tabId - 标签页 ID
   */
  clearTab(tabId) {
    delete this.store[tabId];
    this._clearSession(tabId);
  }

  /**
   * 清除指定 tab 的 activeNoteId（离开详情页时）
   * @param {number} tabId - 标签页 ID
   */
  clearActiveNoteId(tabId) {
    const tab = this.store[tabId];
    if (tab) {
      tab.activeNoteId = null;
      this._persist(tabId);
    }
  }

  /**
   * 清除指定 tab 的 noteList（离开搜索页时）
   * @param {number} tabId - 标签页 ID
   */
  clearNoteList(tabId) {
    const tab = this.store[tabId];
    if (tab) {
      tab.noteList = [];
      this._persist(tabId);
    }
  }

  // ==================== 生命周期 ====================

  /**
   * 从 chrome.storage.session 恢复所有 tab 数据（SW 启动时调用）
   */
  async restore() {
    try {
      const all = await chrome.storage.session.get(null);
      for (const [key, value] of Object.entries(all)) {
        const match = key.match(/^xhs_data_(\d+)$/);
        if (match && value) {
          this.store[Number(match[1])] = value;
        }
      }
      console.log('[DataManager] 从 session storage 恢复数据完成');
    } catch (e) {
      console.warn('[DataManager] session storage 恢复失败:', e.message);
    }
  }

  /**
   * 删除已关闭 tab 的数据
   * @param {number} tabId - 标签页 ID
   */
  onTabRemoved(tabId) {
    delete this.store[tabId];
    this._clearSession(tabId);
  }

  // ==================== 私有方法：累积策略 ====================

  /**
   * 创建空的 tab 数据结构
   * @returns {Object}
   */
  _createEmptyTab() {
    return {
      noteDetailList: [],
      noteList: [],
      commentsByNote: {},
      activeNoteId: null,
      userProfiles: [],
      userNotesByUser: {},
      searchSuggest: [],
    };
  }

  /**
   * 笔记详情：按 noteId 去重累积，已有则更新，设置 activeNoteId
   * @param {Object} tab - tab 数据
   * @param {Object[]} data - 笔记数组
   */
  _addNoteDetailList(tab, data) {
    if (!Array.isArray(data)) return;
    const existing = new Set(tab.noteDetailList.map(n => n.noteId));
    for (const n of data) {
      if (!n.noteId) continue;
      if (existing.has(n.noteId)) {
        const idx = tab.noteDetailList.findIndex(d => d.noteId === n.noteId);
        if (idx >= 0) tab.noteDetailList[idx] = n;
      } else {
        tab.noteDetailList.push(n);
        existing.add(n.noteId);
      }
    }
    if (data.length > 0 && data[0].noteId) {
      tab.activeNoteId = data[0].noteId;
    }
  }

  /**
   * 笔记列表：按 noteId 去重累积
   * @param {Object} tab - tab 数据
   * @param {Object[]} data - 笔记数组
   */
  _addNoteList(tab, data) {
    if (!Array.isArray(data)) return;
    const existing = new Set(tab.noteList.map(n => n.noteId));
    for (const n of data) {
      if (n.noteId && !existing.has(n.noteId)) {
        tab.noteList.push(n);
        existing.add(n.noteId);
      }
    }
  }

  /**
   * 评论：按 noteId 分组，组内按 commentId 去重累积
   * 从 apiUrl 的 note_id 参数获取笔记 ID，fallback 到 activeNoteId
   * @param {Object} tab - tab 数据
   * @param {Object[]} data - 评论数组
   * @param {string} [apiUrl] - 原始请求 URL
   */
  _addComments(tab, data, apiUrl) {
    if (!Array.isArray(data)) return;
    let noteId = tab.activeNoteId;
    try {
      const urlObj = new URL(apiUrl, 'https://www.xiaohongshu.com');
      const urlNoteId = urlObj.searchParams.get('note_id');
      if (urlNoteId) noteId = urlNoteId;
    } catch (e) {
      console.warn('[DataManager] 解析评论 URL 失败:', e.message);
    }
    if (!noteId) return;
    if (!tab.commentsByNote[noteId]) {
      tab.commentsByNote[noteId] = [];
    }
    const existing = new Set(tab.commentsByNote[noteId].map(c => c.commentId));
    for (const c of data) {
      if (c.commentId && !existing.has(c.commentId)) {
        tab.commentsByNote[noteId].push(c);
        existing.add(c.commentId);
      }
    }
  }

  /**
   * 子评论：合并到父评论的 subComments 数组
   * @param {Object} tab - tab 数据
   * @param {{ rootCommentId: string, comments: Object[] }} data - 子评论数据
   */
  _addSubComments(tab, data) {
    if (!data?.rootCommentId || !data?.comments?.length || !tab.activeNoteId) return;
    const noteComments = tab.commentsByNote[tab.activeNoteId] || [];
    const parent = noteComments.find(c => c.commentId === data.rootCommentId);
    if (parent) {
      if (!parent.subComments) parent.subComments = [];
      const existing = new Set(parent.subComments.map(sc => sc.commentId));
      for (const sc of data.comments) {
        if (sc.commentId && !existing.has(sc.commentId)) {
          parent.subComments.push(sc);
          existing.add(sc.commentId);
        }
      }
    }
  }

  /**
   * 用户资料：按 userId 去重累积，已有则更新
   * @param {Object} tab - tab 数据
   * @param {Object} data - 用户资料对象
   */
  _addUserProfile(tab, data) {
    if (!data) return;
    const uid = data.userId || data.redId;
    if (!uid) return;
    const idx = tab.userProfiles.findIndex(p => (p.userId || p.redId) === uid);
    if (idx >= 0) {
      tab.userProfiles[idx] = data;
    } else {
      tab.userProfiles.push(data);
    }
  }

  /**
   * 用户笔记：按 userId 分组，组内按 noteId 去重累积
   * 从 apiUrl 的 user_id 参数获取用户 ID，fallback 到最近的 userProfile
   * @param {Object} tab - tab 数据
   * @param {Object[]} data - 笔记数组
   * @param {string} [apiUrl] - 原始请求 URL
   */
  _addUserNotes(tab, data, apiUrl) {
    if (!Array.isArray(data)) return;
    let userId = '_unknown';
    try {
      const urlObj = new URL(apiUrl, 'https://www.xiaohongshu.com');
      userId = urlObj.searchParams.get('user_id') || '_unknown';
    } catch (e) {
      console.warn('[DataManager] 解析 userNotes URL 失败:', e.message);
    }
    if (userId === '_unknown') {
      const lastProfile = tab.userProfiles[tab.userProfiles.length - 1];
      userId = lastProfile?.userId || lastProfile?.redId || '_unknown';
    }
    if (!tab.userNotesByUser[userId]) {
      tab.userNotesByUser[userId] = [];
    }
    const existing = new Set(tab.userNotesByUser[userId].map(n => n.noteId));
    for (const n of data) {
      if (n.noteId && !existing.has(n.noteId)) {
        tab.userNotesByUser[userId].push(n);
        existing.add(n.noteId);
      }
    }
  }

  // ==================== 私有方法：持久化 ====================

  /**
   * 将指定 tab 数据持久化到 chrome.storage.session
   * @param {number} tabId - 标签页 ID
   */
  async _persist(tabId) {
    try {
      const data = this.store[tabId];
      if (!data) return;
      await chrome.storage.session.set({
        [`xhs_data_${tabId}`]: data,
      });
    } catch (e) {
      console.warn('[DataManager] 持久化失败:', e.message);
    }
  }

  /**
   * 清除 session storage 中指定 tab 的数据
   * @param {number} tabId - 标签页 ID
   */
  async _clearSession(tabId) {
    try {
      await chrome.storage.session.remove([`xhs_data_${tabId}`]);
    } catch (e) {
      console.warn('[DataManager] 清除 session 失败:', e.message);
    }
  }
}

// 全局单例
const dataManager = new DataManager();
