/**
 * DataProcessor 基类 + 公用工具函数
 * 职责：定义数据处理器的统一接口，提供各 Processor 共用的工具函数
 * 运行环境：Content Script (ISOLATED world)
 * 被 extractor.js 通过 ProcessorFactory 调用
 *
 * 接口规范：
 *   parse(raw, url)                      → 解析原始 API 响应为结构化数据
 *   update(dataStore, parsed, url, ctx)  → 将解析后的数据写入缓存
 *   getCache(dataStore)                  → 从缓存中读取该类型的数据
 *   clearCache(dataStore)                → 清除该类型的缓存
 */

/**
 * ProcessorContext — 只读上下文，供 Processor 读取跨类型状态
 * 避免 Processor 直接持有 dataStore 引用，限制写入范围
 *
 * @typedef {Object} ProcessorContext
 * @property {function(): string} getPageUrl - 获取当前页面 URL
 * @property {function(): string|null} getActiveNoteId - 获取当前查看的笔记 ID
 * @property {function(string): Object[]} getCommentsByNote - 获取指定笔记的评论数组
 * @property {function(): Object|null} getLastProfile - 获取最近一个用户资料
 */

class DataProcessor {
  /**
   * @param {string} apiType - 处理器对应的 API 类型标识（如 'searchSuggest'）
   */
  constructor(apiType) {
    /** @type {string} */
    this.apiType = apiType;
  }

  /**
   * 解析原始 API 响应为结构化数据
   * 子类必须实现此方法
   * @param {Object} raw - API 原始响应 JSON
   * @param {string} url - 请求 URL（部分解析器需从 URL 提取参数）
   * @returns {Object|Object[]|null} 解析后的结构化数据，解析失败返回 null
   */
  parse(raw, url) {
    throw new Error(`[DataProcessor] ${this.apiType}: parse() 未实现`);
  }

  /**
   * 将解析后的数据更新到数据缓存
   * 子类必须实现此方法，定义具体的缓存策略（替换/累积/分组等）
   * @param {Object} dataStore - 数据缓存对象
   * @param {Object|Object[]} parsed - parse() 的返回值
   * @param {string} url - 原始请求 URL
   * @param {ProcessorContext} ctx - 只读上下文，提供跨类型状态访问
   */
  update(dataStore, parsed, url, ctx) {
    throw new Error(`[DataProcessor] ${this.apiType}: update() 未实现`);
  }

  /**
   * 从数据缓存中读取该类型的数据
   * 默认实现按 apiType 作为 key 读取，子类可覆盖
   * @param {Object} dataStore - 数据缓存对象
   * @returns {Object|Object[]|null} 缓存的数据
   */
  getCache(dataStore) {
    return dataStore[this.apiType] || null;
  }

  /**
   * 清除该类型的缓存数据
   * 默认实现将字段重置为空数组或 null，子类可覆盖
   * @param {Object} dataStore - 数据缓存对象
   */
  clearCache(dataStore) {
    dataStore[this.apiType] = Array.isArray(dataStore[this.apiType]) ? [] : null;
  }
}

// ========== 公用工具函数（供各 Processor 和 extractor.js 共用）==========

/**
 * 按指定 ID 字段对数组去重，新元素追加到目标数组
 * @param {Object[]} target - 目标数组（会被修改）
 * @param {Object[]} incoming - 待合并的新元素
 * @param {string} idField - 用于去重的字段名
 */
function deduplicateAndAppend(target, incoming, idField) {
  const existingIds = new Set(target.map(item => item[idField]));
  for (const item of incoming) {
    if (item[idField] && !existingIds.has(item[idField])) {
      target.push(item);
      existingIds.add(item[idField]);
    }
  }
}

/**
 * 修复 URL 协议，将 http:// 替换为 https://
 * Chrome 扩展不允许加载 HTTP 资源（Mixed Content）
 * @param {string} url - 原始 URL
 * @returns {string} 修复后的 URL，空值返回空字符串
 */
function fixUrl(url) {
  if (typeof url === 'string' && url.startsWith('http://')) {
    return url.replace('http://', 'https://');
  }
  return url || '';
}

/**
 * 判断 URL 是否为笔记详情页
 * 匹配 /explore/{noteId} 或 /discovery/item/{noteId} 格式
 * @param {string} url - 页面 URL
 * @returns {boolean} 是否为笔记详情页
 */
function isNoteDetailPage(url) {
  return /\/explore\/[a-zA-Z0-9]+/.test(url) || /\/discovery\/item\/[a-zA-Z0-9]+/.test(url);
}

/**
 * 把多种时间格式（unix 毫秒/秒、ISO 字符串、相对时间文案）尽量转为 ISO 8601 字符串
 * 转换失败时原样返回字符串，避免丢失原始信息
 * @param {string|number} value - 原始时间值
 * @returns {string} ISO 8601 字符串，失败时返回原值或空串
 */
function toIsoTime(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    // 小红书 API 部分接口返回秒级时间戳，做长度判断后归一化为毫秒
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? '' : d.toISOString();
  }
  if (typeof value === 'string') {
    const num = Number(value);
    if (!isNaN(num) && /^\d+$/.test(value)) {
      return toIsoTime(num);
    }
    const d = new Date(value);
    if (!isNaN(d.getTime())) return d.toISOString();
    // 相对时间文案（如"2 天前"）无法解析，原样返回
    return value;
  }
  return '';
}
