/**
 * CommentsProcessor — 评论列表数据处理器
 * 职责：解析评论列表 API 响应，按笔记 ID 分组管理评论缓存
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v2/comment/page
 *
 * 缓存策略：按 noteId 分组，组内按 commentId 去重累积
 * 依赖：通过 URL 参数获取 note_id，fallback 到 ctx.getActiveNoteId()
 */

class CommentsProcessor extends DataProcessor {
  constructor() {
    super('comments');
  }

  /**
   * 解析评论列表 API 响应
   * 仅提取一级评论；楼中楼数据（sub_comments）不入库，subCommentCount 仅作为统计字段保留
   * @param {Object} raw - /api/sns/web/v2/comment/page 响应
   * @param {string} url - 请求 URL
   * @returns {Comment[]} 标准化一级评论数组
   */
  parse(raw, url) {
    const comments = raw?.data?.comments || [];
    return comments.map(c => ({
      commentId: c.id,
      content: c.content,
      user: {
        userId: c.user_info?.user_id,
        nickname: c.user_info?.nickname,
        avatar: c.user_info?.image,
      },
      likeCount: c.like_count || 0,
      subCommentCount: c.sub_comment_count || 0,
      createTime: c.create_time,
      ipLocation: c.ip_location || '',
    }));
  }

  /**
   * 按 noteId 分组存储评论，组内按 commentId 去重累积
   * 优先从 API URL 参数获取 note_id（更可靠），fallback 到 activeNoteId
   * @param {Object} dataStore - 数据缓存
   * @param {Comment[]} parsed - 解析后的评论数组
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文
   */
  update(dataStore, parsed, url, ctx) {
    let noteId = ctx.getActiveNoteId();
    try {
      const urlObj = new URL(url, 'https://www.xiaohongshu.com');
      const urlNoteId = urlObj.searchParams.get('note_id');
      if (urlNoteId) noteId = urlNoteId;
    } catch (e) {
      console.warn('[XHS Helper] 解析评论 URL 失败:', e.message);
    }
    if (noteId) {
      if (!dataStore.commentsByNote[noteId]) {
        dataStore.commentsByNote[noteId] = [];
      }
      deduplicateAndAppend(dataStore.commentsByNote[noteId], parsed, 'commentId');
    }
  }

  /**
   * @param {Object} dataStore
   * @returns {Object.<string, Comment[]>}
   */
  getCache(dataStore) {
    return dataStore.commentsByNote || {};
  }

  /**
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    dataStore.commentsByNote = {};
  }
}
