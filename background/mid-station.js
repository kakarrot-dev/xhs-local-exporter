/**
 * MidStation — 中转站存储管理器
 * 职责：维护"中转站"扁平时间流，存放用户主动采集的笔记/博主/下拉词
 * 运行环境：Service Worker（通过 importScripts 加载，提供全局 midStation 实例）
 *
 * 设计原则（2026-05-11 修订）：
 *   - 单一入口：所有上层模块通过 midStation API 增删改查
 *   - 全局共享：不按 tabId 隔离，所有 tab 的数据汇入同一时间流
 *   - 本会话保留：chrome.storage.session（浏览器关闭即清空，SW 重启不丢）
 *   - 主动触发：仅 SW 在 ACTIVE_COLLECT 会话期间或调用 snapshot 时才写入
 *   - 异步广播：变更时通过 port + sendMessage 双通道通知 sidepanel + content scripts
 *
 * 数据结构（chrome.storage.session.xhs_mid_station）：
 *   {
 *     items: MidStationItem[],   // 按时间倒序
 *     updatedAt: number          // ms 时间戳
 *   }
 *
 * 单条数据 MidStationItem：
 *   {
 *     id: string,                // {type}-{nativeId}
 *     type: 'note'|'creator'|'keyword',
 *     title: string,             // 列表显示用
 *     timestamp: number,         // 入库 ms 时间戳
 *     raw: object                // 完整原始数据
 *   }
 */

// ==================== 常量 ====================

/** chrome.storage.session 存储 key */
const MID_STATION_STORAGE_KEY = 'xhs_mid_station';

/** 中转站容量软警示阈值（D12 软提示） */
const MID_STATION_CAPACITY_WARNING = 200;

/** title 字段在列表显示的最大长度（超过截断） */
const MID_STATION_TITLE_MAX = 60;

// ==================== MidStation 类 ====================

class MidStation {
  constructor() {
    /**
     * 内存缓存（与 chrome.storage.session 同步）
     * @type {{ items: Array<Object>, updatedAt: number }}
     */
    this.cache = { items: [], updatedAt: 0 };

    /** 是否已经从 storage 恢复过 */
    this.restored = false;
  }

  // ==================== 数据写入 ====================

  /**
   * 添加一条数据到中转站
   * 同 id 已存在时合并 raw + 更新 collectedAs（保留原有时间戳，避免重复刷新到顶）
   * @param {'note'|'creator'|'keyword'} type - 数据形态
   * @param {Object} raw - 原始数据对象
   * @param {string} [collectedAs] - 用户主动采集动作标识（如 'comments' / 'note-images'）
   * @returns {Promise<{added: boolean, item: Object|null}>} 是否真的新增、生成的条目
   */
  async addItem(type, raw, collectedAs) {
    await this._ensureRestored();
    const id = buildItemId(type, raw);
    if (!id) return { added: false, item: null };

    const existing = this.cache.items.find(it => it.id === id);
    if (existing) {
      // 已存在：浅合并 raw 字段（后采集不丢前一次的丰富数据），更新 collectedAs 为最近一次动作
      existing.raw = mergeRaw(existing.raw, raw);
      existing.title = extractTitle(type, existing.raw);
      if (collectedAs) existing.collectedAs = collectedAs;
      this.cache.updatedAt = Date.now();
      await this._persist();
      return { added: false, item: existing };
    }

    const item = {
      id,
      type,
      title: extractTitle(type, raw),
      timestamp: Date.now(),
      collectedAs: collectedAs || null,
      raw,
    };
    // 时间倒序：新数据放在数组开头
    this.cache.items.unshift(item);
    this.cache.updatedAt = Date.now();
    await this._persist();
    return { added: true, item };
  }

  /**
   * 批量添加（同一次 API 响应中的多条）
   * 单条已存在时合并 raw + 更新 collectedAs；新条目时间戳错开 1ms，保证排序稳定
   *
   * 顺序说明（2026-05-13 修复 · "creator-notes 看起来像随机"问题）：
   *   XHS 的 user_posted / feed 类 API 默认按发布时间 desc 返回（rawList[0] = 最新一条）。
   *   旧实现按 0→N 顺序循环 unshift，导致 cache.items[0] = rawList[N]（最老），列表反序。
   *   现改为 N→0 反向遍历：rawList[N]（最老）先 unshift，rawList[0]（最新）最后 unshift
   *   并拿到最大 timestamp，最终停在 cache.items 顶部，列表呈现 "最新在上"。
   *   该改动影响所有 addBatch 调用方（page-notes / creator-notes / noteList / noteDetailList）。
   *
   * @param {'note'|'creator'|'keyword'} type - 数据形态
   * @param {Object[]} rawList - 原始数据数组，约定 rawList[0] 是 API 返回的"最新一条"
   * @param {string} [collectedAs] - 用户主动采集动作标识
   * @returns {Promise<{addedCount: number, items: Object[]}>}
   */
  async addBatch(type, rawList, collectedAs) {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return { addedCount: 0, items: [] };
    }
    await this._ensureRestored();

    const addedItems = [];
    let now = Date.now();
    for (let i = rawList.length - 1; i >= 0; i--) {
      const raw = rawList[i];
      const id = buildItemId(type, raw);
      if (!id) continue;
      const existing = this.cache.items.find(it => it.id === id);
      if (existing) {
        existing.raw = mergeRaw(existing.raw, raw);
        existing.title = extractTitle(type, existing.raw);
        if (collectedAs) existing.collectedAs = collectedAs;
        continue;
      }
      const item = {
        id,
        type,
        title: extractTitle(type, raw),
        timestamp: now++,
        collectedAs: collectedAs || null,
        raw,
      };
      this.cache.items.unshift(item);
      addedItems.push(item);
    }
    this.cache.updatedAt = Date.now();
    await this._persist();
    return { addedCount: addedItems.length, items: addedItems };
  }

  // ==================== 数据读取 ====================

  /**
   * 获取中转站全量数据
   * @returns {Promise<{items: Object[], updatedAt: number}>}
   */
  async getAll() {
    await this._ensureRestored();
    return {
      items: this.cache.items.slice(),
      updatedAt: this.cache.updatedAt,
    };
  }

  /**
   * 获取当前中转站条数
   * @returns {Promise<number>}
   */
  async getCount() {
    await this._ensureRestored();
    return this.cache.items.length;
  }

  /**
   * 是否达到容量警示阈值
   * @returns {Promise<boolean>}
   */
  async isOverCapacityWarning() {
    const count = await this.getCount();
    return count >= MID_STATION_CAPACITY_WARNING;
  }

  // ==================== 数据删除 ====================

  /**
   * 删除单条数据
   * @param {string} id - 中转站条目 id
   * @returns {Promise<boolean>} 是否真的删除
   */
  async deleteById(id) {
    await this._ensureRestored();
    const before = this.cache.items.length;
    this.cache.items = this.cache.items.filter(it => it.id !== id);
    const changed = this.cache.items.length !== before;
    if (changed) {
      this.cache.updatedAt = Date.now();
      await this._persist();
    }
    return changed;
  }

  /**
   * 批量删除（按 id 列表）
   * @param {string[]} ids - 中转站条目 id 列表
   * @returns {Promise<number>} 实际删除条数
   */
  async deleteByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    await this._ensureRestored();
    const idSet = new Set(ids);
    const before = this.cache.items.length;
    this.cache.items = this.cache.items.filter(it => !idSet.has(it.id));
    const removed = before - this.cache.items.length;
    if (removed > 0) {
      this.cache.updatedAt = Date.now();
      await this._persist();
    }
    return removed;
  }

  /**
   * 清空全部
   * @returns {Promise<void>}
   */
  async clearAll() {
    await this._ensureRestored();
    this.cache.items = [];
    this.cache.updatedAt = Date.now();
    await this._persist();
  }

  /**
   * 还原一批被删除的条目（撤销支持）
   * 保留条目原 id / timestamp / collectedAs / raw，按 timestamp 排序插回 items
   * 若同 id 已存在则跳过（避免重复）
   * @param {Array<Object>} items - 之前被删除的 MidStationItem 副本
   * @returns {Promise<{restored: number}>}
   */
  async restoreItems(items) {
    if (!Array.isArray(items) || items.length === 0) return { restored: 0 };
    await this._ensureRestored();
    const existingIds = new Set(this.cache.items.map(it => it.id));
    let restored = 0;
    for (const it of items) {
      if (!it || !it.id || existingIds.has(it.id)) continue;
      this.cache.items.push({
        id: it.id,
        type: it.type,
        title: it.title,
        timestamp: it.timestamp || Date.now(),
        collectedAs: it.collectedAs || null,
        raw: it.raw || {},
      });
      existingIds.add(it.id);
      restored++;
    }
    if (restored > 0) {
      // 按 timestamp 倒序重排，让恢复的条目回到原位置
      this.cache.items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      this.cache.updatedAt = Date.now();
      await this._persist();
    }
    return { restored };
  }

  // ==================== 生命周期 ====================

  /**
   * 首次访问时从 chrome.storage.session 恢复，幂等
   */
  async _ensureRestored() {
    if (this.restored) return;
    try {
      const result = await chrome.storage.session.get(MID_STATION_STORAGE_KEY);
      const stored = result[MID_STATION_STORAGE_KEY];
      if (stored && Array.isArray(stored.items)) {
        this.cache = {
          items: stored.items,
          updatedAt: stored.updatedAt || 0,
        };
      }
    } catch (e) {
      console.warn('[MidStation] 恢复失败:', e.message);
    }
    this.restored = true;
  }

  /**
   * 持久化到 chrome.storage.session
   */
  async _persist() {
    try {
      await chrome.storage.session.set({
        [MID_STATION_STORAGE_KEY]: this.cache,
      });
    } catch (e) {
      console.warn('[MidStation] 持久化失败:', e.message);
    }
  }
}

// ==================== 工具函数 ====================

/**
 * 根据数据类型 + raw 构造唯一 id
 * @param {'note'|'creator'|'keyword'} type - 数据类型
 * @param {Object} raw - 原始数据
 * @returns {string|null} id 字符串，无法构造时返回 null
 */
function buildItemId(type, raw) {
  if (!raw) return null;
  switch (type) {
    case 'note': {
      const nid = raw.noteId || raw.note_id || raw.id;
      return nid ? `note-${nid}` : null;
    }
    case 'creator': {
      const uid = raw.userId || raw.user_id || raw.red_id || raw.redId;
      return uid ? `creator-${uid}` : null;
    }
    case 'keyword': {
      // 一组下拉词作为一条中转站记录，id 用 groupId（2026-05-11 修订）
      const grp = raw.groupId || raw.group_id;
      return grp ? `keyword-${grp}` : null;
    }
    default:
      return null;
  }
}

/**
 * 从 raw 中提取列表显示用的 title 文案
 * @param {'note'|'creator'|'keyword'} type - 数据类型
 * @param {Object} raw - 原始数据
 * @returns {string} title 文案
 */
function extractTitle(type, raw) {
  if (!raw) return '';
  let title = '';
  switch (type) {
    case 'note':
      title = raw.title || raw.displayTitle || raw.desc || '(无标题笔记)';
      break;
    case 'creator':
      title = `@${raw.nickname || '(未知博主)'}`;
      break;
    case 'keyword': {
      // 一组下拉词 = 一条记录，title 展示「源词的下拉：词1 · 词2 · 词3 …共 N 个」
      const source = raw.sourceKeyword || raw.source_keyword || '';
      const words = Array.isArray(raw.keywords) ? raw.keywords : [];
      const head = words.slice(0, 3).join(' · ');
      const remain = words.length > 3 ? ` …共 ${words.length} 个` : '';
      title = source
        ? `「${source}」的下拉：${head}${remain}`
        : (head ? `下拉词组：${head}${remain}` : '下拉词组（空）');
      break;
    }
  }
  return truncate(String(title).trim(), MID_STATION_TITLE_MAX);
}

/**
 * 字符串截断（超过 max 加省略号）
 * @param {string} str - 输入字符串
 * @param {number} max - 最大长度
 * @returns {string}
 */
function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

/**
 * 合并两次采集的 raw 数据（浅合并 + 关键数组字段取更丰富的一个）
 * 避免"先采图片、后采评论"时图片字段被空 raw 覆盖
 * @param {Object} prev - 旧 raw
 * @param {Object} next - 新 raw
 * @returns {Object} 合并后的 raw
 */
function mergeRaw(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const merged = { ...prev, ...next };
  // 关键数组字段：取长度较大的一个，避免后采集覆盖丢数据
  const richFields = ['images', 'comments', 'recentTitles', 'keywords'];
  for (const field of richFields) {
    const a = prev[field];
    const b = next[field];
    if (Array.isArray(a) && Array.isArray(b)) {
      merged[field] = a.length >= b.length ? a : b;
    } else if (Array.isArray(a) && !Array.isArray(b)) {
      merged[field] = a;
    } else if (!Array.isArray(a) && Array.isArray(b)) {
      merged[field] = b;
    }
  }
  return merged;
}

// ==================== 全局单例 ====================

const midStation = new MidStation();
