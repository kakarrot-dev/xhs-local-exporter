const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('creator SSR notes reach the station after the user starts collection', async () => {
  const store = {};
  const event = () => ({ addListener() {} });
  let backgroundListener;
  const location = { href: 'https://www.xiaohongshu.com/user/profile/creator1', origin: 'https://www.xiaohongshu.com' };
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

  const listeners = [];
  const window = {
    location, fetch() {},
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
  const notes = Array.from({ length: 30 }, (_, i) => ({
    id: String(i + 1).padStart(24, '0'), noteCard: { noteId: String(i + 1).padStart(24, '0'), displayTitle: `note ${i}`, type: 'normal', cover: {}, interactInfo: {} },
    index: i, exposed: false, ssrRendered: true, xsecToken: '',
  }));
  window.__INITIAL_STATE__ = { user: { userPageData: { basicInfo: { userId: 'creator1', nickname: 'creator' } }, notes: [notes, [], [], [], []] } };
  delete window.__INITIAL_STATE__;
  const extractorChrome = { runtime: { sendMessage(message, callback) { backgroundListener(message, { tab }, callback); } } };
  const extractor = vm.createContext({ ...shared, chrome: extractorChrome });
  for (const file of ['base', 'factory', 'search-suggest', 'note-list', 'user-profile', 'user-notes', 'note-detail', 'comments']) {
    vm.runInContext(source(`content/processors/${file}.js`), extractor);
  }
  vm.runInContext(source('content/extractor.js'), extractor);
  await new Promise(resolve => setImmediate(resolve));
  const before = await send({ type: 'GET_MID_STATION' }, {});
  assert.equal(before.items.length, 0, '被动浏览不能写入中转站');
  const result = await send({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options: { count: 20, visibleNoteIds: notes.map(note => note.id) } });
  assert.equal(result.ok, true);
  const after = await send({ type: 'GET_MID_STATION' }, {});
  assert.equal(after.items.length, 20);
});

test('repeated creator list and detail collections retain three notes and merge all detail data', async () => {
  const store = {};
  const event = () => ({ addListener() {} });
  let listener;
  const tab = { id: 1, url: 'https://www.xiaohongshu.com/user/profile/creator1' };
  const chrome = {
    storage: { session: { async get(key) { return key === null ? { ...store } : { [key]: store[key] }; }, async set(value) { Object.assign(store, value); }, async remove(key) { delete store[key]; } } },
    sidePanel: { setPanelBehavior: async () => {} }, action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: { sendMessage: async () => {}, query(_query, callback) { callback([tab]); }, onRemoved: event(), onActivated: event(), onUpdated: event() },
    runtime: { onConnect: event(), onMessage: { addListener(fn) { listener = fn; } }, sendMessage: async () => {} },
  };
  const context = vm.createContext({ console: { log() {}, warn() {} }, chrome, URL, Date, setTimeout(callback) { callback(); } });
  context.importScripts = (...files) => files.forEach(file => vm.runInContext(source(`background/${file}`), context));
  vm.runInContext(source('background/service-worker.js'), context);
  const send = (message, sender = { tab }) => new Promise(resolve => listener(message, sender, resolve));
  await send({ type: 'GET_PAGE_TYPE' });
  const ids = [1, 2, 3].map(n => String(n).repeat(24));
  await send({ type: 'XHS_DATA', apiType: 'userNotes', data: ids.slice(0, 2).map(noteId => ({ noteId, displayTitle: 'API title' })), apiUrl: 'https://www.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=creator1' });
  const cards = ids.map((noteId, i) => ({ noteId, displayTitle: `card ${i}`, likedCount: '12', source: 'creator-card' }));
  const options = { count: 3, visibleNoteIds: ids, visibleNoteCards: cards };
  const listResult = await send({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options });
  assert.equal(listResult.ok, true);
  const afterList = await send({ type: 'GET_MID_STATION' }, {});
  assert.equal(afterList.items.length, 3, '列表采集先保存三篇');
  const detailResult = await send({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options: { ...options, withDetail: true } });
  assert.equal(detailResult.ok, true);
  for (const [i, noteId] of ids.entries()) {
    await send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [{ noteId, desc: `正文 ${i}`, images: [`image-${i}`] }] });
    await new Promise(resolve => setImmediate(resolve));
  }
  await send({ type: 'COLLECT_PROGRESS', target: 'creator-notes', stage: 'done' });
  const afterDetails = await send({ type: 'GET_MID_STATION' }, {});
  assert.equal(afterDetails.items.length, 3);
  for (const [i, noteId] of ids.entries()) {
    const item = afterDetails.items.find(entry => entry.raw.noteId === noteId);
    assert.ok(item, `第 ${i + 1} 篇必须存在`);
    assert.equal(item.raw.desc, `正文 ${i}`);
    assert.equal(item.raw.images[0], `image-${i}`);
  }
});
