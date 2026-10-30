/**
 * NoteDetailProcessor — 笔记详情数据处理器
 * 职责：解析笔记详情/feed API 响应，根据页面类型选择不同缓存策略
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v1/feed
 *
 * 缓存策略（条件分支）：
 *   - 详情页（/explore/{id}）→ 累积到 noteDetailList，按 noteId 去重更新，设置 activeNoteId
 *   - 首页 feed → 替换 noteList（与页面瀑布流保持同步）
 */

class NoteDetailProcessor extends DataProcessor {
  constructor() {
    super('noteDetailList');
  }

  /**
   * 解析笔记详情 API 响应
   * 提取笔记标题、图片/视频、互动数据、作者信息等
   * 兼容 API 格式（snake_case）和 SSR 格式（camelCase）
   * @param {Object} raw - /api/sns/web/v1/feed 响应
   * @param {string} url - 请求 URL
   * @returns {NoteItem[]} 标准化笔记对象数组
   */
  parse(raw, url) {
    const items = raw?.data?.items || [];
    return items.map(item => {
      const note = item.note_card || item.noteCard || item;
      const user = note.user || note.author || {};
      const interact = note.interact_info || note.interactInfo || {};
      const sourceImages = Array.isArray(note.image_list) ? note.image_list
        : (Array.isArray(note.imageList) ? note.imageList : null);
      const images = (sourceImages || []).map(img => fixUrl(img?.url_default || img?.urlDefault || img?.url || (typeof img === 'string' ? img : '')));
      return {
        noteId: note.note_id || note.noteId || item.id,
        url: `https://www.xiaohongshu.com/explore/${note.note_id || note.noteId || item.id}`,
        type: note.type === 'video' ? 'video' : 'image',
        title: note.title || note.display_title || note.displayTitle || '',
        cover: fixUrl(note.cover?.url_default || note.cover?.urlDefault || note.cover?.url || (typeof note.cover === 'string' ? note.cover : '') || (note.image_list || note.imageList || [])[0]?.url_default || ''),
        desc: note.desc || note.description || '',
        tags: (note.tag_list || note.tagList || []).map(t => typeof t === 'string' ? t : t.name),
        images,
        // 空正文或空图片数组可能是合法内容；字段缺失或图片缺地址则不能确认完整。
        detailAvailability: {
          description: typeof note.desc === 'string' || typeof note.description === 'string',
          images: sourceImages !== null && images.every(Boolean),
        },
        video: fixUrl(note.video?.media?.stream?.h264?.[0]?.master_url || note.video?.media?.stream?.h265?.[0]?.master_url || note.video?.media?.stream?.h264?.[0]?.backup_urls?.[0] || ''),
        mediaUrls: note.type === 'video'
          ? [fixUrl(note.video?.media?.stream?.h264?.[0]?.master_url || note.video?.media?.stream?.h265?.[0]?.master_url || note.video?.media?.stream?.h264?.[0]?.backup_urls?.[0] || '')].filter(Boolean)
          : images,
        author: {
          userId: user.user_id || user.userId,
          nickname: user.nickname,
          avatar: fixUrl(user.avatar || user.image || user.imageb || ''),
        },
        stats: {
          liked: interact.liked_count || interact.likedCount || '0',
          collected: interact.collected_count || interact.collectedCount || '0',
          commented: interact.comment_count || interact.commentCount || '0',
          shared: interact.share_count || interact.shareCount || '0',
        },
        time: note.time || '',
        lastUpdateTime: note.last_update_time || note.lastUpdateTime || '',
        ipLocation: note.ip_location || note.ipLocation || '',
      };
    });
  }

  /**
   * 累积存储到 noteDetailList（已有则更新），设置 activeNoteId
   * @param {Object} dataStore - 数据缓存
   * @param {NoteItem[]} parsed - 解析后的笔记数组
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文
   */
  update(dataStore, parsed, url, ctx) {
    if (!Array.isArray(parsed)) return;

    const existingIds = new Set(dataStore.noteDetailList.map(n => n.noteId));
    for (const n of parsed) {
      if (!n.noteId) continue;
      if (existingIds.has(n.noteId)) {
        const idx = dataStore.noteDetailList.findIndex(d => d.noteId === n.noteId);
        if (idx >= 0) dataStore.noteDetailList[idx] = n;
      } else {
        dataStore.noteDetailList.push(n);
      }
    }
    if (parsed.length > 0) {
      dataStore.activeNoteId = parsed[0].noteId;
    }
  }

  /**
   * @param {Object} dataStore
   * @returns {NoteItem[]}
   */
  getCache(dataStore) {
    return dataStore.noteDetailList || [];
  }

  /**
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    dataStore.noteDetailList = [];
    dataStore.activeNoteId = null;
  }
}
