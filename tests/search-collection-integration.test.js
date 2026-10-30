const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the v2 search response flows into only the currently visible filtered results', async () => {
  const store = {};
  const event = () => ({ addListener() {} });
  let backgroundListener;
  const location = { href: 'https://www.xiaohongshu.com/search_result?keyword=test', origin: 'https://www.xiaohongshu.com' };
  const tab = { id: 1, url: location.href };
  const chrome = {
    storage: { session: { async get(key) { return key === null ? { ...store } : { [key]: store[key] }; }, async set(value) { Object.assign(store, value); }, async remove(key) { delete store[key]; } } },
    sidePanel: { setPanelBehavior: async () => {} }, action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: { sendMessage: async () => {}, query(_query, callback) { callback([tab]); }, onRemoved: event(), onActivated: event(), onUpdated: event() },
    runtime: { onConnect: event(), onMessage: { addListener(fn) { backgroundListener = fn; } }, sendMessage: async () => {} },
  };
  const context = vm.createContext({ console: { log() {}, warn() {} }, chrome, URL, Date, setTimeout(callback) { callback(); } });
  context.importScripts = (...files) => files.forEach(file => vm.runInContext(source(`background/${file}`), context));
  vm.runInContext(source('background/service-worker.js'), context);
  await Promise.resolve();
  const send = (message, sender = { tab }) => new Promise(resolve => backgroundListener(message, sender, resolve));
  await send({ type: 'GET_PAGE_TYPE' });

  const items = ['111111111111111111111111', '222222222222222222222222'].map((id, index) => ({
    id, model_type: 'note', note_card: { display_title: `结果${index}`, type: 'normal', user: {}, cover: {}, interact_info: {} },
  }));
  const listeners = [];
  const window = {
    location, fetch: async () => ({ clone: () => ({ json: async () => ({ success: true, code: 0, data: { items } }) }) }),
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
    postMessage(data) { for (const listener of [...listeners]) listener({ data, origin: location.origin, source: window }); },
  };
  const document = { readyState: 'loading', documentElement: {}, addEventListener() {}, querySelector() { return null; } };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function open() {};
  XMLHttpRequest.prototype.send = function send() {};
  class MutationObserver { observe() {} disconnect() {} }
  const shared = { console: { log() {}, warn() {} }, location, window, document, MutationObserver, setTimeout() {}, XMLHttpRequest, URL };
  vm.runInNewContext(source('content/interceptor.js'), shared);
  const extractor = vm.createContext({ ...shared, chrome: { runtime: { sendMessage(message, callback) { backgroundListener(message, { tab }, callback); } } } });
  for (const file of ['base', 'factory', 'search-suggest', 'note-list', 'user-profile', 'user-notes', 'note-detail', 'comments']) {
    vm.runInContext(source(`content/processors/${file}.js`), extractor);
  }
  vm.runInContext(source('content/extractor.js'), extractor);
  await window.fetch('https://so.xiaohongshu.com/api/sns/web/v2/search/notes');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send({ type: 'GET_MID_STATION' }, {})).items.length, 0);
  const result = await send({ type: 'ACTIVE_COLLECT', target: 'page-notes', options: { count: 20, visibleNoteIds: [items[1].id] } });
  assert.equal(result.ok, true);
  const saved = (await send({ type: 'GET_MID_STATION' }, {})).items;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].raw.noteId, items[1].id);
});

test('suggestions travel through interceptor, extractor and worker with the input keyword', async () => {
  const store = {};
  const event = () => ({ addListener() {} });
  let backgroundListener;
  const location = { href: 'https://www.xiaohongshu.com/search_result?keyword=咖啡', origin: 'https://www.xiaohongshu.com' };
  const tab = { id: 1, url: location.href };
  const chrome = {
    storage: { session: { async get(key) { return key === null ? { ...store } : { [key]: store[key] }; }, async set(value) { Object.assign(store, value); }, async remove(key) { delete store[key]; } } },
    sidePanel: { setPanelBehavior: async () => {} }, action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: { sendMessage: async (_tabId, msg) => msg.type === 'GET_SEARCH_KEYWORD' ? { keyword: '咖啡豆' } : undefined, query(_query, callback) { callback([tab]); }, onRemoved: event(), onActivated: event(), onUpdated: event() },
    runtime: { onConnect: event(), onMessage: { addListener(fn) { backgroundListener = fn; } }, sendMessage: async () => {} },
  };
  const context = vm.createContext({ console: { log() {}, warn() {} }, chrome, URL, Date, setTimeout(callback) { callback(); } });
  context.importScripts = (...files) => files.forEach(file => vm.runInContext(source(`background/${file}`), context));
  vm.runInContext(source('background/service-worker.js'), context);
  await Promise.resolve();
  const send = (message, sender = { tab }) => new Promise(resolve => backgroundListener(message, sender, resolve));
  await send({ type: 'GET_PAGE_TYPE' });
  const listeners = [];
  const window = {
    location, fetch: async () => ({ clone: () => ({ json: async () => ({ data: { sug_items: [{ text: '咖啡豆推荐' }] } }) }) }),
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
    postMessage(data) { for (const listener of [...listeners]) listener({ data, origin: location.origin, source: window }); },
  };
  const document = { readyState: 'loading', documentElement: {}, addEventListener() {}, querySelector() { return null; } };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function open() {};
  XMLHttpRequest.prototype.send = function send() {};
  class MutationObserver { observe() {} disconnect() {} }
  const shared = { console: { log() {}, warn() {} }, location, window, document, MutationObserver, setTimeout() {}, XMLHttpRequest, URL };
  vm.runInNewContext(source('content/interceptor.js'), shared);
  const extractor = vm.createContext({ ...shared, chrome: { runtime: { sendMessage(message, callback) { backgroundListener(message, { tab }, callback); } } } });
  for (const file of ['base', 'factory', 'search-suggest', 'note-list', 'user-profile', 'user-notes', 'note-detail', 'comments']) vm.runInContext(source(`content/processors/${file}.js`), extractor);
  vm.runInContext(source('content/extractor.js'), extractor);
  await window.fetch('/api/sns/web/v1/search/recommend?keyword=咖啡豆');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send({ type: 'GET_MID_STATION' }, {})).items.length, 0);
  const result = await send({ type: 'ACTIVE_COLLECT', target: 'keyword', options: { searchKeyword: '咖啡豆' } });
  assert.equal(result.ok, true);
  const saved = (await send({ type: 'GET_MID_STATION' }, {})).items;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].raw.sourceKeyword, '咖啡豆');
  assert.equal(saved[0].raw.keywords[0], '咖啡豆推荐');
});
