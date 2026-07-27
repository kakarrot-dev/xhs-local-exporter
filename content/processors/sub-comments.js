/**
 * SubCommentsProcessor — 子评论数据处理器
 * 职责：解析子评论 API 响应，将子评论合并到对应的父评论下
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v2/comment/sub/page
 *
 * 缓存策略：不维护独立缓存字段，直接挂载到 commentsByNote[noteId][i].subComments
 * 依赖：ctx.getActiveNoteId() 确定当前笔记，从 URL 参数获取 root_comment_id 定位父评论
 */

class SubCommentsProcessor extends DataProcessor {
  constructor() {
    super('subComments');
  }

  /**
   * 解析子评论 API 响应
   * @param {Object} raw - /api/sns/web/v2/comment/sub/page 响应
   * @param {string} url - 请求 URL，包含 root_comment_id 参数
   * @returns {{ rootCommentId: string, comments: SubComment[] }} 子评论数据
   */
  parse(raw, url) {
    let rootCommentId = '';
    try {
      const urlObj = new URL(url, 'https://www.xiaohongshu.com');
      rootCommentId = urlObj.searchParams.get('root_comment_id') || '';
    } catch (e) {
      console.warn('[XHS Helper] 解析子评论 URL 失败:', e.message);
    }

    const comments = raw?.data?.comments || [];
    return {
      rootCommentId,
      comments: comments.map(c => ({
        commentId: c.id,
        content: c.content,
        user: {
          userId: c.user_info?.user_id,
          nickname: c.user_info?.nickname,
          avatar: c.user_info?.image,
        },
        likeCount: c.like_count || 0,
        createTime: c.create_time,
        targetComment: {
          userId: c.target_comment?.user_info?.user_id || '',
          nickname: c.target_comment?.user_info?.nickname || '',
        },
      })),
    };
  }

  /**
   * 将子评论合并到对应父评论的 subComments 数组
   * 通过 rootCommentId 在 commentsByNote[activeNoteId] 中定位父评论
   * @param {Object} dataStore - 数据缓存
   * @param {{ rootCommentId: string, comments: SubComment[] }} parsed - 解析后的子评论数据
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文
   */
  update(dataStore, parsed, url, ctx) {
    const noteId = ctx.getActiveNoteId();
    if (!parsed?.rootCommentId || !parsed?.comments?.length || !noteId) return;

    const noteComments = dataStore.commentsByNote[noteId] || [];
    const parent = noteComments.find(c => c.commentId === parsed.rootCommentId);
    if (parent) {
      if (!parent.subComments) parent.subComments = [];
      deduplicateAndAppend(parent.subComments, parsed.comments, 'commentId');
    }
  }

  /**
   * 子评论没有独立缓存字段，挂载在 comments 下
   * @param {Object} dataStore
   * @returns {null}
   */
  getCache(dataStore) {
    return null;
  }

  /**
   * 子评论的清除由 CommentsProcessor 负责（清 commentsByNote 时一并清除）
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    // 由 CommentsProcessor.clearCache 级联清除
  }
}
