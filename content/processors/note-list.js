/**
 * NoteListProcessor — 搜索结果笔记列表数据处理器
 * 职责：解析搜索结果 API 响应，管理笔记列表缓存
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v1/search/notes
 *
 * 缓存策略：按 noteId 去重累积（支持翻页加载，不丢失前几页数据）
 */

class NoteListProcessor extends DataProcessor {
  constructor() {
    super('noteList');
  }

  /**
   * 解析搜索结果 API 响应
   * 只保留 model_type 为 'note' 的结果（过滤广告和其他类型）
   * @param {Object} raw - /api/sns/web/v1/search/notes 响应
   * @param {string} url - 请求 URL
   * @returns {NoteItem[]} 搜索结果笔记数组
   */
  parse(raw, url) {
    // 兼容两种数据源：
    //   API 响应：raw.data.items（snake_case 字段）
    //   SSR 数据：raw 直接是数组（camelCase 字段）
    const items = Array.isArray(raw) ? raw : (raw?.data?.items || []);
    return items
      .filter(item => (item.model_type || item.modelType) === 'note')
      .map(item => {
        const note = item.note_card || item.noteCard || {};
        const noteId = note.note_id || note.noteId || item.id;
        const interact = note.interact_info || note.interactInfo || {};
        const likedCount = interact.liked_count || interact.likedCount || '0';
        const commentCount = interact.comment_count || interact.commentCount || '0';
        const collectedCount = interact.collected_count || interact.collectedCount || '0';
        return {
          noteId,
          url: `https://www.xiaohongshu.com/explore/${noteId}`,
          title: note.display_title || note.displayTitle || '',
          type: note.type === 'video' ? 'video' : (note.type === 'normal' ? 'image' : (note.type || 'image')),
          cover: fixUrl(note.cover?.url_default || note.cover?.urlDefault || note.cover?.url_pre || note.cover?.urlPre || note.cover?.url || (typeof note.cover === 'string' ? note.cover : '')),
          author: {
            userId: note.user?.user_id || note.user?.userId,
            nickname: note.user?.nickname || note.user?.nick_name || note.user?.nickName,
            avatar: note.user?.avatar,
          },
          // 兼容字段：likedCount 保留以避免下游历史依赖；stats 为新接入维度
          likedCount,
          stats: {
            liked: likedCount,
            commented: commentCount,
            collected: collectedCount,
          },
        };
      });
  }

  /**
   * 按 noteId 去重累积笔记列表（支持翻页加载）
   * @param {Object} dataStore - 数据缓存
   * @param {NoteItem[]} parsed - 解析后的笔记列表
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文（本处理器未使用）
   */
  update(dataStore, parsed, url, ctx) {
    if (!Array.isArray(parsed)) return;
    // 已存在的 noteId 不能简单跳过——切换排序后 API 重发同一组 note 但 interact_info 是新维度的值，
    // 这里覆盖式合并 stats / likedCount，让 SW 反推 sortBy 时拿到的是页面"当前 sort"下的数字
    const byId = new Map(dataStore.noteList.map((n, idx) => [n.noteId, idx]));
    for (const item of parsed) {
      if (!item || !item.noteId) continue;
      const existingIdx = byId.get(item.noteId);
      if (existingIdx === undefined) {
        dataStore.noteList.push(item);
        byId.set(item.noteId, dataStore.noteList.length - 1);
      } else {
        const exist = dataStore.noteList[existingIdx];
        dataStore.noteList[existingIdx] = {
          ...exist,
          ...item,
          stats: { ...(exist.stats || {}), ...(item.stats || {}) },
        };
      }
    }
  }

  /**
   * @param {Object} dataStore
   * @returns {NoteItem[]}
   */
  getCache(dataStore) {
    return dataStore.noteList || [];
  }

  /**
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    dataStore.noteList = [];
  }
}
