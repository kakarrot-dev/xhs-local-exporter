/**
 * UserNotesProcessor — 用户笔记列表数据处理器
 * 职责：解析用户笔记列表 API 响应，按用户 ID 分组管理缓存
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v1/user_posted
 *
 * 缓存策略：按 userId 分组，组内按 noteId 去重累积
 * 依赖：通过 ctx.getLastProfile() 获取 fallback userId
 */

class UserNotesProcessor extends DataProcessor {
  constructor() {
    super('userNotes');
  }

  /**
   * 解析用户笔记列表 API 响应
   * 兼容 SSR 格式（noteCard 嵌套）和 API 格式（扁平结构）
   * @param {Object} raw - /api/sns/web/v1/user_posted 响应
   * @param {string} url - 请求 URL
   * @returns {UserNote[]} 用户笔记对象数组
   */
  parse(raw, url) {
    const notes = raw?.data?.notes || [];
    return notes.map(n => {
      const card = n.noteCard || n;
      const rawTime = card.time || card.create_time || card.createTime || card.publish_time || card.publishTime || '';
      return {
        noteId: card.note_id || card.noteId || n.id || '',
        type: (card.type === 'video') ? 'video' : 'image',
        displayTitle: card.display_title || card.displayTitle || '',
        cover: fixUrl(card.cover?.urlDefault || card.cover?.urlPre || card.cover?.url || (typeof card.cover === 'string' ? card.cover : '')),
        likedCount: card.interact_info?.liked_count || card.interactInfo?.likedCount || '0',
        time: rawTime,
        // 中转站重构新增字段（2026-05-11）：把 time 统一为 ISO 8601 字符串
        publishTime: toIsoTime(rawTime),
      };
    });
  }

  /**
   * 按 userId 分组存储用户笔记，组内按 noteId 去重累积
   * 优先从 API URL 参数解析 user_id（避免快速切换主页时笔记挂到错误用户），
   * fallback 到最近浏览的 userProfile 的 userId
   * @param {Object} dataStore - 数据缓存
   * @param {UserNote[]} parsed - 解析后的笔记数组
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文
   */
  update(dataStore, parsed, url, ctx) {
    let userId = '_unknown';
    try {
      const urlObj = new URL(url, 'https://www.xiaohongshu.com');
      userId = urlObj.searchParams.get('user_id') || '_unknown';
    } catch (e) {
      console.warn('[XHS Helper] 解析 userNotes URL 失败:', e.message);
    }
    // fallback 到最近的 userProfile
    if (userId === '_unknown') {
      const lastProfile = ctx.getLastProfile();
      userId = lastProfile?.userId || lastProfile?.redId || '_unknown';
    }
    if (!dataStore.userNotesByUser[userId]) {
      dataStore.userNotesByUser[userId] = [];
    }
    deduplicateAndAppend(dataStore.userNotesByUser[userId], parsed, 'noteId');
  }

  /**
   * @param {Object} dataStore
   * @returns {Object.<string, UserNote[]>}
   */
  getCache(dataStore) {
    return dataStore.userNotesByUser || {};
  }

  /**
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    dataStore.userNotesByUser = {};
  }
}
