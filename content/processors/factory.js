/**
 * ProcessorFactory — 数据处理器工厂
 * 职责：管理所有 DataProcessor 实例的注册和查找
 * 运行环境：Content Script (ISOLATED world)
 * 被 extractor.js 初始化并使用
 *
 * 使用方式：
 *   const factory = new ProcessorFactory();
 *   factory.register(new SearchSuggestProcessor());
 *   const processor = factory.get('searchSuggest');
 */

class ProcessorFactory {
  constructor() {
    /**
     * 已注册的处理器映射表
     * @type {Map<string, DataProcessor>}
     */
    this.processors = new Map();

    /**
     * apiType 别名映射（如 'searchSug' → 'searchSuggest'）
     * 用于多个 API 端点共享同一个 Processor 的场景
     * @type {Map<string, string>}
     */
    this.aliases = new Map();
  }

  /**
   * 注册一个 Processor 实例
   * @param {DataProcessor} processor - DataProcessor 子类实例
   * @param {string[]} [aliases] - 该 Processor 的 apiType 别名列表
   */
  register(processor, aliases = []) {
    this.processors.set(processor.apiType, processor);
    for (const alias of aliases) {
      this.aliases.set(alias, processor.apiType);
    }
  }

  /**
   * 根据 apiType 获取对应的 Processor
   * 优先精确匹配，其次查找别名
   * @param {string} apiType - API 类型标识
   * @returns {DataProcessor|null} 对应的 Processor 实例，未注册返回 null
   */
  get(apiType) {
    const processor = this.processors.get(apiType);
    if (processor) return processor;

    const realType = this.aliases.get(apiType);
    if (realType) return this.processors.get(realType) || null;

    return null;
  }

  /**
   * 检查某个 apiType 是否已注册（含别名）
   * @param {string} apiType - API 类型标识
   * @returns {boolean}
   */
  has(apiType) {
    return this.processors.has(apiType) || this.aliases.has(apiType);
  }

  /**
   * 批量清除所有已注册 Processor 的缓存
   * @param {Object} dataStore - 数据缓存对象
   */
  clearAll(dataStore) {
    for (const processor of this.processors.values()) {
      processor.clearCache(dataStore);
    }
  }
}
