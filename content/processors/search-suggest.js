/**
 * SearchSuggestProcessor — 搜索下拉词数据处理器
 * 职责：解析搜索下拉词 API 响应，管理下拉词缓存
 * 运行环境：Content Script (ISOLATED world)
 * 对应 API：/api/sns/web/v1/search/recommend、/api/sns/web/v1/sug
 *
 * 缓存策略：每次替换为最新结果（下拉词是实时推荐，无需累积历史）
 */

class SearchSuggestProcessor extends DataProcessor {
  constructor() {
    super('searchSuggest');
  }

  /**
   * 解析搜索下拉词 API 响应
   * 兼容两种 API 端点的不同响应格式：
   *   - /search/recommend → data.sug_items
   *   - /sug → data.items 或 data 直接是数组
   *
   * @param {Object} raw - API 原始响应
   * @param {string} url - 请求 URL
   * @returns {SearchKeyword[]} 标准化的关键词对象数组
   *
   * @typedef {Object} SearchKeyword
   * @property {string} keyword - 关键词文本
   * @property {string} type - 关键词类型
   * @property {string} icon - 图标 URL
   * @property {string} traceId - 追踪 ID
   */
  parse(raw, url) {
    const items = raw?.data?.sug_items || raw?.data?.items || raw?.data || [];
    if (!Array.isArray(items)) return [];
    return items.map(item => ({
      keyword: item.text || item.keyword || item.name || item.query || '',
      type: item.type || '',
      icon: item.icon || '',
      traceId: item.trace_id || '',
    })).filter(item => item.keyword);
  }

  /**
   * 替换缓存为最新的下拉词结果
   * 下拉词是搜索框输入时的实时推荐，每次搜索都会变化，不需要累积
   * @param {Object} dataStore - 数据缓存
   * @param {SearchKeyword[]} parsed - 解析后的下拉词数组
   * @param {string} url - 原始请求 URL（本处理器未使用）
   * @param {ProcessorContext} ctx - 只读上下文（本处理器未使用）
   */
  update(dataStore, parsed, url, ctx) {
    dataStore.searchSuggest = parsed;
  }

  /**
   * 读取缓存的下拉词数据
   * @param {Object} dataStore - 数据缓存
   * @returns {SearchKeyword[]} 下拉词数组
   */
  getCache(dataStore) {
    return dataStore.searchSuggest || [];
  }

  /**
   * 清除下拉词缓存
   * @param {Object} dataStore - 数据缓存
   */
  clearCache(dataStore) {
    dataStore.searchSuggest = [];
  }
}
