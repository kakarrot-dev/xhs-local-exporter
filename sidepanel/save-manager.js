/**
 * Save Manager — 中转站导出系统
 * 职责：把中转站 MidStationItem[] 导出为本地文件（ZIP / JSON / Markdown / TXT）
 *       提供「下载本笔记图片/视频」单笔记媒体打包入口（评审稿 §6）
 * 运行环境：Side Panel 页面（被 sidepanel.html 引入）
 * 上游：sidepanel.js（调用 SaveManager.exportFromMidStation / exportSingleNoteMedia）
 * 下游：service-worker.js（通过 DOWNLOAD_IMAGE 消息代理下载 CDN 图片，绕过 CORS）
 *       lib/jszip.min.js（ZIP 打包）
 *
 * 设计变更（vs 旧版）：
 *   - 删除所有数量硬上限（笔记 20 / 评论 50 / 账号 10 / 账号笔记 50，G5/D8）
 *   - 数据源从中转站 raw 来，不再从 tab dataManager 拿
 *   - 文件名格式：xhs-helper-{YYYY-MM-DD-HHmmss}-{N}条.{ext}
 *   - ZIP 包含评审稿 §12 模板 README.txt
 *   - 暴露统一 window.SaveManager 对象
 */

(function () {
  'use strict';

  // ==================== 常量 ====================

  /** 文件名中可能引入路径分隔的非法字符集 */
  const FILENAME_INVALID = /[\\/:*?"<>|#\s]/g;

  /** MIME 类型到文件扩展名的映射表 */
  const MIME_TO_EXT = {
    'image/webp': 'webp',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
  };

  // ==================== 工具函数 ====================

  /**
   * 输出笔记互动统计 — 按数据来源区分维度数
   * 2026-05-12 二次修订：
   *   - 详情来源（note-images / note-text / note-full / comments / creator withDetail）→ 三项「赞 X · 藏 Y · 评 Z」
   *   - 列表来源（page-notes / 博主笔记不带 withDetail / note-list）→ 仅一项，按 sortBy 选择
   *     （小红书 feed/搜索 API 只返回当前 sortBy 维度的真实数字，强行输出三项会出现 "藏 0 · 评 0" 误导）
   * @param {Object} raw - MidStationItem.raw
   * @param {string|null} [collectedAs] - 条目的 collectedAs 标签，决定走详情 or 列表分支
   * @returns {string} 详情来源 "赞 63 · 藏 12 · 评 5"；列表来源 "赞 1.3万"
   */
  function formatNoteInteractLine(raw, collectedAs) {
    const stats = raw.stats || {};
    const liked = stats.liked || raw.likeCount || raw.likedCount || 0;
    // 列表来源判定：白名单 + creator-notes 走 raw.desc 兜底（withDetail 模式 mergeRaw 后会有 desc）
    const c = collectedAs || null;
    const isListSource = (
      c === 'page-notes'
      || c === 'note-list'
      || ((c === 'creator-notes' || c === 'creator-full') && !raw.desc)
    );
    if (isListSource) {
      const sortBy = raw.sortBy || null;
      // 优先用卡片上抓回的展示数字，保持与小红书页面 UI 一致
      if (sortBy === 'most_commented') {
        return `评 ${raw.displayValue || stats.commented || raw.commentCount || 0}`;
      }
      if (sortBy === 'most_collected') {
        return `藏 ${raw.displayValue || stats.collected || 0}`;
      }
      return `赞 ${raw.displayValue || liked}`;
    }
    const collected = stats.collected || raw.collectedCount || 0;
    const commented = stats.commented || raw.commentCount || 0;
    return `赞 ${liked} · 藏 ${collected} · 评 ${commented}`;
  }

  /**
   * 生成 YYYY-MM-DD-HHmmss 时间戳，用于文件名
   * @param {Date} [date] - 可选指定日期，默认现在
   * @returns {string}
   */
  function formatTimestamp(date) {
    const d = date || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  /**
   * 生成 YYYY-MM-DD HH:mm:ss 时间戳（README 用）
   * @param {Date} [date]
   * @returns {string}
   */
  function formatTimestampReadable(date) {
    const d = date || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  /**
   * 按格式生成最终下载文件名：xhs-helper-{ts}-{N}条.{ext}
   * @param {number} count - 条数
   * @param {string} ext - 扩展名（不含点）
   * @returns {string}
   */
  function makeFileName(count, ext) {
    return `xhs-helper-${formatTimestamp()}-${count}条.${ext}`;
  }

  /**
   * 把字符串净化为可安全用作文件路径片段
   * @param {string} str
   * @returns {string}
   */
  function sanitizePathSegment(str) {
    return (str || '').replace(FILENAME_INVALID, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 80);
  }

  /**
   * 从 URL 推断图片扩展名（兜底用）
   * @param {string} url
   * @returns {string}
   */
  function getImageExtFromUrl(url) {
    const clean = String(url || '').split(/[?!#]/)[0];
    const m = clean.match(/\.(jpg|jpeg|png|gif|webp|svg|mp4|mov|webm)$/i);
    return m ? m[1].toLowerCase() : 'jpg';
  }

  /**
   * 根据 MIME 取扩展名
   * @param {string} mimeType
   * @returns {string}
   */
  function getExtFromMime(mimeType) {
    return MIME_TO_EXT[mimeType] || '';
  }

  /**
   * 触发浏览器下载
   * @param {Blob} blob
   * @param {string} filename
   */
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * 通过 service-worker 代理下载二进制资源（绕过 CORS）
   * @param {string} url
   * @returns {Promise<{blob: Blob, realExt: string}|null>}
   */
  async function fetchAsset(url) {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_IMAGE', url });
      if (response?.error) {
        console.warn('[SaveManager] 资源下载失败:', url, response.error);
        return null;
      }
      if (!response?.data) return null;
      const res = await fetch(response.data);
      const blob = await res.blob();
      const realExt = getExtFromMime(response.mimeType || blob.type);
      return { blob, realExt };
    } catch (e) {
      console.warn('[SaveManager] 资源下载异常:', url, e.message);
      return null;
    }
  }

  // ==================== 中转站数据展平 ====================

  /**
   * 把中转站 items 按 type 分类
   * @param {Array<{id, type, title, timestamp, raw}>} items
   * @returns {{notes: Object[], creators: Object[], keywords: Object[]}}
   */
  function classifyItems(items) {
    const notes = [];
    const creators = [];
    const keywords = [];
    items.forEach(it => {
      if (it.type === 'note') notes.push(it);
      else if (it.type === 'creator') creators.push(it);
      else if (it.type === 'keyword') keywords.push(it);
    });
    return { notes, creators, keywords };
  }

  /**
   * 提取笔记图片 URL 列表（兼容多种字段命名）
   * @param {Object} rawNote
   * @returns {string[]}
   */
  function extractNoteImages(rawNote) {
    if (!rawNote) return [];
    const urls = [];
    if (Array.isArray(rawNote.images)) {
      rawNote.images.forEach(img => {
        if (typeof img === 'string') urls.push(img);
        else if (img && typeof img === 'object') {
          const u = img.urlDefault || img.url || img.urlPre || '';
          if (u) urls.push(u);
        }
      });
    }
    const cover = rawNote.cover;
    if (cover) {
      const cu = typeof cover === 'string' ? cover : (cover.urlDefault || cover.url || cover.urlPre || '');
      if (cu && !urls.includes(cu)) urls.unshift(cu);
    }
    return urls;
  }

  /**
   * 提取笔记视频 URL（如果是 video 类型）
   * @param {Object} rawNote
   * @returns {string[]}
   */
  function extractNoteVideos(rawNote) {
    if (!rawNote) return [];
    if (rawNote.type !== 'video') return [];
    const urls = [];
    const v = rawNote.video || rawNote.videoUrl || rawNote.videoInfo;
    if (typeof v === 'string') urls.push(v);
    else if (v && typeof v === 'object') {
      const u = v.url || v.urlDefault || v.masterUrl || '';
      if (u) urls.push(u);
    }
    return urls;
  }

  // ==================== 输出生成器 ====================

  /**
   * 生成 README.txt 文本（评审稿 §12 模板，G6）
   * @param {{notes: Object[], creators: Object[], keywords: Object[]}} cls
   * @param {string} formatLabel - "ZIP（JSON + Markdown + 媒体链接）" 等
   * @returns {string}
   */
  function generateReadme(cls, formatLabel) {
    const total = cls.notes.length + cls.creators.length + cls.keywords.length;
    const lines = [];
    lines.push('# XHS Helper 导出文件说明');
    lines.push('');
    lines.push(`导出时间：${formatTimestampReadable()}`);
    lines.push(`数据条数：${total} 条（笔记 ${cls.notes.length} / 博主 ${cls.creators.length} / 下拉词 ${cls.keywords.length}）`);
    lines.push(`导出格式：${formatLabel}`);
    lines.push('');
    lines.push('## 文件结构');
    lines.push('');
    lines.push('- data.json          - 结构化数据（所有字段）');
    lines.push('- notes.md           - 笔记内容（Markdown 可读版）');
    lines.push('- creators.md        - 博主资料');
    lines.push('- keywords.txt       - 下拉词列表');
    lines.push('');
    lines.push('## 关于图片与视频');
    lines.push('');
    lines.push('由于技术限制，批量导出的图片/视频仅为链接形式。');
    lines.push('批量导出保留原始媒体链接；如需媒体文件，请在单篇笔记页使用媒体下载。');
    lines.push('');
    lines.push('单笔记媒体下载会单独生成 ZIP，包含可下载的图片和视频文件。');
    lines.push('');
    return lines.join('\n');
  }

  /**
   * 生成 data.json（中转站完整结构化数据）
   * @param {{notes: Object[], creators: Object[], keywords: Object[]}} cls
   * @returns {string} JSON 字符串
   */
  function generateDataJson(cls) {
    return JSON.stringify({
      exportTime: new Date().toISOString(),
      version: '1.0',
      source: 'xhs-helper',
      counts: {
        notes: cls.notes.length,
        creators: cls.creators.length,
        keywords: cls.keywords.length,
      },
      notes: cls.notes.map(it => ({
        id: it.id,
        capturedAt: it.timestamp,
        ...it.raw,
      })),
      creators: cls.creators.map(it => ({
        id: it.id,
        capturedAt: it.timestamp,
        ...it.raw,
      })),
      keywords: cls.keywords.map(it => ({
        id: it.id,
        capturedAt: it.timestamp,
        ...it.raw,
      })),
    }, null, 2);
  }

  /**
   * 生成 notes.md
   * @param {Object[]} noteItems - MidStationItem 笔记数组
   * @returns {string}
   */
  function generateNotesMd(noteItems) {
    if (noteItems.length === 0) return '# 笔记\n\n（无）\n';
    const lines = [];
    lines.push('# 笔记');
    lines.push('');
    lines.push(`> 共 ${noteItems.length} 篇`);
    lines.push('');
    noteItems.forEach((it, i) => {
      const r = it.raw || {};
      lines.push(`## ${i + 1}. ${r.title || r.displayTitle || it.title || '(无标题)'}`);
      lines.push('');
      lines.push('| 字段 | 值 |');
      lines.push('|------|-----|');
      lines.push(`| 作者 | ${r.author?.nickname || r.authorNickname || '-'} |`);
      lines.push(`| 笔记 ID | ${r.noteId || '-'} |`);
      lines.push(`| 类型 | ${r.type === 'video' ? '视频' : '图文'} |`);
      // 互动数据按笔记来源选择维度：列表来源（page-notes / 博主笔记列表）只展示一项；
      // 详情来源（note-* / comments / creator withDetail）展示三项「赞 · 藏 · 评」
      lines.push(`| 互动 | ${formatNoteInteractLine(r, it.collectedAs)} |`);
      if (r.publishTime) lines.push(`| 发布时间 | ${r.publishTime} |`);
      if (r.ipLocation) lines.push(`| 发布地 | ${r.ipLocation} |`);
      // G2 决策：本地导出图片/视频均为 URL 链接
      const noteCover = r.cover || r.coverUrl || r.cover_url || '';
      const noteVideo = r.video || r.videoUrl || r.video_url || '';
      if (noteCover) lines.push(`| 封面 | ${noteCover} |`);
      if (noteVideo) lines.push(`| 视频 | ${noteVideo} |`);
      if (r.url) lines.push(`| 笔记链接 | ${r.url} |`);
      lines.push('');
      if (r.desc) {
        lines.push(r.desc);
        lines.push('');
      }
      const noteImages = Array.isArray(r.images) ? r.images : (Array.isArray(r.imageList) ? r.imageList : []);
      if (noteImages.length > 0) {
        lines.push(`### 图片（${noteImages.length} 张）`);
        lines.push('');
        noteImages.forEach((img, idx) => {
          const url = typeof img === 'string' ? img : (img?.url || img?.urlDefault || '');
          if (url) lines.push(`${idx + 1}. ${url}`);
        });
        lines.push('');
      }
      if (Array.isArray(r.tags) && r.tags.length > 0) {
        lines.push('标签：' + r.tags.map(t => '#' + t).join(' '));
        lines.push('');
      }
      if (Array.isArray(r.comments) && r.comments.length > 0) {
        lines.push(`### 评论（${r.comments.length} 条）`);
        lines.push('');
        r.comments.forEach(c => {
          lines.push(`- **${c.user?.nickname || c.userNickname || '匿名'}**：${c.content || ''}（赞 ${c.likeCount || 0}）`);
        });
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    });
    return lines.join('\n');
  }

  /**
   * 生成 creators.md
   * @param {Object[]} creatorItems
   * @returns {string}
   */
  function generateCreatorsMd(creatorItems) {
    if (creatorItems.length === 0) return '# 博主资料\n\n（无）\n';
    const lines = [];
    lines.push('# 博主资料');
    lines.push('');
    lines.push(`> 共 ${creatorItems.length} 个`);
    lines.push('');
    creatorItems.forEach((it, i) => {
      const r = it.raw || {};
      lines.push(`## ${i + 1}. @${r.nickname || '(未知)'}`);
      lines.push('');
      if (it.collectedAs === 'search-creators') {
        lines.push('最近采集来自搜索结果卡片，本次仅包含页面展示的摘要字段。');
        lines.push('');
      }
      lines.push('| 字段 | 值 |');
      lines.push('|------|-----|');
      lines.push(`| 用户 ID | ${r.userId || r.redId || '-'} |`);
      lines.push(`| 小红书号 | ${r.redId || '-'} |`);
      lines.push(`| 性别 | ${r.gender || '-'} |`);
      lines.push(`| 粉丝 | ${r.stats?.fans || r.fansCount || '-'} |`);
      if (it.collectedAs === 'search-creators') lines.push(`| 笔记数 | ${r.noteCount || '-'} |`);
      lines.push(`| 获赞与收藏 | ${r.stats?.interaction || r.interactionCount || '-'} |`);
      lines.push('');
      if (r.desc) {
        lines.push('简介：');
        lines.push('');
        lines.push(r.desc);
        lines.push('');
      }
      if (Array.isArray(r.recentTitles) && r.recentTitles.length > 0) {
        lines.push(`### 近期作品（${r.recentTitles.length}）`);
        lines.push('');
        // 兼容旧版字符串数组 + 新版 [{ title, type, likedCount }] 对象数组
        r.recentTitles.forEach((t, idx) => {
          if (typeof t === 'string') {
            lines.push(`${idx + 1}. ${t}`);
          } else if (t && typeof t === 'object' && t.title) {
            const typeText = t.type === 'video' ? '视频' : '图文';
            const liked = t.likedCount != null ? ` · 👍 ${t.likedCount}` : '';
            lines.push(`${idx + 1}. ${t.title} [${typeText}${liked}]`);
          }
        });
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    });
    return lines.join('\n');
  }

  /**
   * 生成 keywords.txt
   * @param {Object[]} keywordItems
   * @returns {string}
   */
  function generateKeywordsTxt(keywordItems) {
    if (keywordItems.length === 0) return '（无下拉词）\n';
    // 每个 item = 一组下拉词（2026-05-11 修订）
    const totalWords = keywordItems.reduce((sum, it) => {
      const arr = it.raw?.keywords;
      return sum + (Array.isArray(arr) ? arr.length : 0);
    }, 0);
    const lines = [];
    lines.push('# 下拉词列表');
    lines.push(`# 共 ${keywordItems.length} 组 / ${totalWords} 个`);
    lines.push('');
    keywordItems.forEach((it, i) => {
      const r = it.raw || {};
      const words = Array.isArray(r.keywords) ? r.keywords : [];
      const sourceLabel = r.sourceKeyword ? `（搜索词：${r.sourceKeyword}）` : '';
      const timeLabel = r.collectTime ? `  采集于 ${r.collectTime}` : '';
      lines.push(`## 第 ${i + 1} 组${sourceLabel}${timeLabel}`);
      words.forEach(w => lines.push(w));
      lines.push('');
    });
    return lines.join('\n');
  }

  /**
   * 生成纯文本汇总（TXT 格式）
   * @param {{notes, creators, keywords}} cls
   * @returns {string}
   */
  function generatePlainTxt(cls) {
    const lines = [];
    lines.push('小红书数据采集报告');
    lines.push(`导出时间：${formatTimestampReadable()}`);
    lines.push(`数据条数：笔记 ${cls.notes.length} / 博主 ${cls.creators.length} / 下拉词 ${cls.keywords.length}`);
    lines.push('');

    if (cls.notes.length > 0) {
      lines.push('━━━━━━━━━━ 笔记 ━━━━━━━━━━');
      lines.push('');
      cls.notes.forEach((it, i) => {
        const r = it.raw || {};
        lines.push(`【${i + 1}】${r.title || it.title || '(无标题)'}`);
        lines.push(`作者：${r.author?.nickname || r.authorNickname || '-'}  类型：${r.type === 'video' ? '视频' : '图文'}`);
        // 互动数据按笔记来源选择维度：列表来源（page-notes / 博主笔记列表）只展示一项；
        // 详情来源（note-* / comments / creator withDetail）展示三项「赞 · 藏 · 评」
        lines.push(formatNoteInteractLine(r, it.collectedAs));
        if (r.publishTime) lines.push(`发布时间：${r.publishTime}`);
        // G2 决策：媒体 URL 写入 TXT
        const txtCover = r.cover || r.coverUrl || r.cover_url || '';
        const txtVideo = r.video || r.videoUrl || r.video_url || '';
        if (txtCover) lines.push(`封面：${txtCover}`);
        if (txtVideo) lines.push(`视频：${txtVideo}`);
        if (r.url) lines.push(`笔记链接：${r.url}`);
        const txtImages = Array.isArray(r.images) ? r.images : (Array.isArray(r.imageList) ? r.imageList : []);
        if (txtImages.length > 0) {
          lines.push(`图片（${txtImages.length} 张）：`);
          txtImages.forEach((img, idx) => {
            const url = typeof img === 'string' ? img : (img?.url || img?.urlDefault || '');
            if (url) lines.push(`  ${idx + 1}. ${url}`);
          });
        }
        if (r.desc) {
          lines.push('');
          lines.push(r.desc);
        }
        if (Array.isArray(r.comments) && r.comments.length > 0) {
          lines.push('');
          lines.push(`评论（${r.comments.length}）：`);
          r.comments.forEach(c => {
            lines.push(`  ${c.user?.nickname || c.userNickname || '匿名'}：${c.content || ''}`);
          });
        }
        lines.push('');
      });
    }

    if (cls.creators.length > 0) {
      lines.push('━━━━━━━━━━ 博主 ━━━━━━━━━━');
      lines.push('');
      cls.creators.forEach((it, i) => {
        const r = it.raw || {};
        lines.push(`【${i + 1}】@${r.nickname || '-'}`);
        lines.push(`ID：${r.userId || r.redId || '-'}`);
        if (it.collectedAs === 'search-creators') {
          lines.push('最近采集：搜索结果卡片（本次仅含页面展示的摘要字段）');
          if (r.redId) lines.push(`小红书号：${r.redId}`);
          if (r.noteCount) lines.push(`笔记数：${r.noteCount}`);
        }
        // 统计字段聚合到一行（缺省字段不展示）
        const statsParts = [];
        if (r.gender) statsParts.push(`性别：${r.gender}`);
        const fans = r.stats?.fans || r.fansCount;
        if (fans) statsParts.push(`粉丝：${fans}`);
        const interaction = r.stats?.interaction || r.interactionCount;
        if (interaction) statsParts.push(`获赞与收藏：${interaction}`);
        if (statsParts.length > 0) lines.push(statsParts.join('  '));
        if (r.desc) {
          lines.push('');
          lines.push('简介：');
          lines.push(r.desc);
        }
        if (Array.isArray(r.recentTitles) && r.recentTitles.length > 0) {
          lines.push('');
          lines.push(`近期作品（${r.recentTitles.length}）：`);
          // 兼容旧版字符串 + 新版 { title, type, likedCount } 对象，每条独占一行
          r.recentTitles.forEach((t, idx) => {
            let title = '';
            let suffix = '';
            if (typeof t === 'string') {
              title = t;
            } else if (t && typeof t === 'object' && t.title) {
              title = t.title;
              const typeText = t.type === 'video' ? '视频' : '图文';
              const liked = t.likedCount != null ? ` · 👍 ${t.likedCount}` : '';
              suffix = ` [${typeText}${liked}]`;
            }
            if (title) {
              lines.push(`  ${idx + 1}. ${title}${suffix}`);
            }
          });
        }
        lines.push('');
      });
    }

    if (cls.keywords.length > 0) {
      lines.push('━━━━━━━━━━ 下拉词 ━━━━━━━━━━');
      lines.push('');
      lines.push(generateKeywordsTxt(cls.keywords));
    }
    return lines.join('\n');
  }

  // ==================== ZIP 打包：常规导出 ====================

  /**
   * ZIP 包：data.json + notes.md + creators.md + keywords.txt + README.txt
   * 不打包图片素材（按评审稿 §12，批量导出图片仅为链接形式）
   * @param {{notes, creators, keywords}} cls
   * @returns {Promise<Blob>}
   */
  async function buildZipBlob(cls) {
    const zip = new JSZip();
    zip.file('README.txt', generateReadme(cls, 'ZIP（JSON + Markdown + 媒体链接）'));
    zip.file('data.json', generateDataJson(cls));
    if (cls.notes.length > 0) zip.file('notes.md', generateNotesMd(cls.notes));
    if (cls.creators.length > 0) zip.file('creators.md', generateCreatorsMd(cls.creators));
    if (cls.keywords.length > 0) zip.file('keywords.txt', generateKeywordsTxt(cls.keywords));
    return zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
  }

  // ==================== 单笔记媒体打包（评审稿 §6） ====================

  /**
   * 把单条笔记的所有图片/视频实时下载并打包为 ZIP
   * @param {Object} rawNote - 笔记 raw 数据
   * @param {(done: number, total: number) => void} [onProgress] - 进度回调
   * @returns {Promise<void>}
   */
  async function exportSingleNoteMedia(rawNote, onProgress) {
    if (!rawNote) throw new Error('笔记数据为空');
    const images = extractNoteImages(rawNote);
    const videos = extractNoteVideos(rawNote);
    const total = images.length + videos.length;
    if (total === 0) {
      throw new Error('本笔记无可下载的图片/视频');
    }

    const zip = new JSZip();
    const noteId = rawNote.noteId || rawNote.note_id || rawNote.id || 'unknown';
    const folder = zip.folder(sanitizePathSegment(`note-${noteId}`));

    // 在 ZIP 内放一份元数据
    folder.file('meta.json', JSON.stringify({
      noteId,
      title: rawNote.title || '',
      desc: rawNote.desc || '',
      author: rawNote.author?.nickname || rawNote.authorNickname || '',
      imageUrls: images,
      videoUrls: videos,
      exportTime: new Date().toISOString(),
    }, null, 2));

    let done = 0;

    for (let i = 0; i < images.length; i++) {
      const url = images[i];
      const result = await fetchAsset(url);
      done++;
      if (onProgress) onProgress(done, total);
      if (result) {
        const ext = result.realExt || getImageExtFromUrl(url);
        folder.file(`image_${i + 1}.${ext}`, result.blob);
      } else {
        // 失败的写入一行 .txt 占位
        folder.file(`image_${i + 1}.failed.txt`, `下载失败：${url}\n`);
      }
    }

    for (let i = 0; i < videos.length; i++) {
      const url = videos[i];
      const result = await fetchAsset(url);
      done++;
      if (onProgress) onProgress(done, total);
      if (result) {
        const ext = result.realExt || getImageExtFromUrl(url);
        folder.file(`video_${i + 1}.${ext}`, result.blob);
      } else {
        folder.file(`video_${i + 1}.failed.txt`, `下载失败：${url}\n`);
      }
    }

    const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
    // 单笔记的下载文件名独立编排，仍走通用前缀
    const filename = `xhs-helper-${formatTimestamp()}-note-${sanitizePathSegment(noteId)}.zip`;
    triggerDownload(blob, filename);
  }

  // ==================== 主入口：从中转站导出 ====================

  /**
   * 从中转站 items 导出（4 种格式之一）
   * @param {Array<{id, type, title, timestamp, raw}>} items - MidStationItem 数组
   * @param {'zip'|'json'|'md'|'txt'} format
   * @returns {Promise<{filename: string}>} 已落盘的文件名（不含路径），供上层显示 / 打开下载夹用
   */
  async function exportFromMidStation(items, format) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('没有可导出的数据');
    }
    const cls = classifyItems(items);
    const count = items.length;

    if (format === 'json') {
      const filename = makeFileName(count, 'json');
      const blob = new Blob([generateDataJson(cls)], { type: 'application/json' });
      triggerDownload(blob, filename);
      return { filename };
    }
    if (format === 'md') {
      // 单文件 markdown：把笔记 + 博主 + 下拉词合并
      const sections = [];
      sections.push(`# XHS Helper 导出（${formatTimestampReadable()}）`);
      sections.push(`> 共 ${count} 条（笔记 ${cls.notes.length} / 博主 ${cls.creators.length} / 下拉词 ${cls.keywords.length}）`);
      sections.push('');
      sections.push(generateNotesMd(cls.notes));
      sections.push(generateCreatorsMd(cls.creators));
      if (cls.keywords.length > 0) {
        sections.push('# 下拉词');
        sections.push('');
        sections.push('```');
        sections.push(generateKeywordsTxt(cls.keywords));
        sections.push('```');
      }
      const filename = makeFileName(count, 'md');
      const blob = new Blob([sections.join('\n')], { type: 'text/markdown' });
      triggerDownload(blob, filename);
      return { filename };
    }
    if (format === 'txt') {
      const filename = makeFileName(count, 'txt');
      const blob = new Blob([generatePlainTxt(cls)], { type: 'text/plain' });
      triggerDownload(blob, filename);
      return { filename };
    }
    if (format === 'zip') {
      const filename = makeFileName(count, 'zip');
      const blob = await buildZipBlob(cls);
      triggerDownload(blob, filename);
      return { filename };
    }
    throw new Error(`不支持的格式：${format}`);
  }

  // ==================== 暴露 API ====================

  /** 暴露到 window 供 sidepanel.js 调用 */
  window.SaveManager = {
    exportFromMidStation,
    exportSingleNoteMedia,
  };
})();
