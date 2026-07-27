/**
 * UserProfileProcessor — 用户资料数据处理器
 * 职责：解析用户主页资料 API 响应，管理用户资料缓存
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v1/user/otherinfo
 *
 * 缓存策略：按 userId 去重累积（同 userId 更新最新数据，新 userId 追加到数组）
 */

class UserProfileProcessor extends DataProcessor {
  constructor() {
    super('userProfile');
  }

  /**
   * 解析用户主页资料 API 响应
   * 提取昵称、头像、粉丝数、标签等信息
   * 兼容 snake_case（API）和 camelCase（SSR）两种字段风格
   * @param {Object} raw - /api/sns/web/v1/user/otherinfo 响应
   * @param {string} url - 请求 URL
   * @returns {UserProfile} 标准化用户资料对象
   */
  parse(raw, url) {
    const user = raw?.data || {};
    const basicInfo = user.basic_info || user.basicInfo || user;
    const interactions = user.interactions || [];
    const tags = user.tags || [];
    const extraInfo = user.extra_info || user.extraInfo || {};

    const tagList = tags.map(t => typeof t === 'string' ? { name: t, tagType: '' } : t);
    const ageTag = tagList.find(t => t.tagType === 'info');
    const locationTag = tagList.find(t => t.tagType === 'location');

    /** @type {Object.<number, string>} 性别映射：0=未知, 1=男, 2=女 */
    const GENDER_MAP = { 0: '未知', 1: '男', 2: '女' };

    return {
      userId: basicInfo.user_id || basicInfo.userId || basicInfo.red_id || '',
      nickname: basicInfo.nickname || '',
      avatar: fixUrl(basicInfo.imageb || basicInfo.avatar || basicInfo.image || ''),
      desc: basicInfo.desc || basicInfo.description || '',
      gender: GENDER_MAP[basicInfo.gender] || '',
      ipLocation: basicInfo.ip_location || basicInfo.ipLocation || '',
      redId: basicInfo.red_id || basicInfo.redId || '',
      age: ageTag?.name || '',
      location: locationTag?.name || '',
      tags: tagList.map(t => t.name).filter(Boolean),
      stats: {
        follows: interactions.find(i => i.type === 'follows')?.count || interactions[0]?.count || basicInfo.follows || '0',
        fans: interactions.find(i => i.type === 'fans')?.count || interactions[1]?.count || basicInfo.fans || '0',
        interaction: interactions.find(i => i.type === 'interaction')?.count || interactions[2]?.count || basicInfo.interaction || '0',
      },
      noteCount: user.tab_public?.count || interactions[3]?.count || basicInfo.note_count || basicInfo.noteCount || 0,
      isVerified: !!(basicInfo.is_official_verified || basicInfo.isOfficialVerified),
      verifiedDesc: basicInfo.official_verified_desc || basicInfo.officialVerifiedDesc || '',
      fstatus: extraInfo.fstatus || '',
      // 中转站重构新增字段（2026-05-11）：本地解析阶段填空值，
      // 由 service-worker 在 userProfile 入中转站时关联同 tab 的 userNotesByUser 计算补齐
      contentType: '',
      recentTitles: [],
    };
  }

  /**
   * 按 userId 去重累积用户资料
   * 同一用户再次浏览时更新数据，新用户追加到数组末尾
   * @param {Object} dataStore - 数据缓存
   * @param {UserProfile} parsed - 解析后的用户资料
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文（本处理器未使用）
   */
  update(dataStore, parsed, url, ctx) {
    if (!parsed) return;
    const uid = parsed.userId || parsed.redId;
    const idx = dataStore.userProfiles.findIndex(p => (p.userId || p.redId) === uid);
    if (idx >= 0) {
      dataStore.userProfiles[idx] = parsed;
    } else {
      dataStore.userProfiles.push(parsed);
    }
  }

  /**
   * @param {Object} dataStore
   * @returns {UserProfile[]}
   */
  getCache(dataStore) {
    return dataStore.userProfiles || [];
  }

  /**
   * @param {Object} dataStore
   */
  clearCache(dataStore) {
    dataStore.userProfiles = [];
  }
}
