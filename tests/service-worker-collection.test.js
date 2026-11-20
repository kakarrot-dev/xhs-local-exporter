const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'background', 'service-worker.js'), 'utf8');

function createWorker(sendToTab = async () => {}, activeTab = undefined, options = {}) {
  let listener;
  let now = 1_000_000;
  class ClockDate extends Date { static now() { return now; } }
  const event = () => ({ addListener() {} });
  const context = {
    console: { log() {}, warn() {} }, URL, Date: ClockDate, setTimeout: options.immediateTimers ? callback => callback() : setTimeout,
    importScripts() {},
    dataManager: { restore() {}, getTabData() { return options.tabData || null; }, addData() {}, getBadgeCount() { return 0; } },
    midStation: { getAll: async () => ({ items: [] }), getCount: async () => 0, ...options.midStation },
    chrome: {
      sidePanel: { setPanelBehavior: async () => {} },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      tabs: { sendMessage: sendToTab, query(_query, callback) { callback(activeTab ? [activeTab] : []); }, onRemoved: event(), onActivated: event(), onUpdated: event() },
      runtime: { onConnect: event(), onMessage: { addListener(fn) { listener = fn; } }, sendMessage: async () => {} },
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  const progress = [];
  context.probePort = { postMessage(message) { progress.push(message); } };
  vm.runInContext('sidePanelPorts.set(1, probePort)', context);
  return {
    send: (message, sender = {}) => new Promise(resolve => listener(message, sender, resolve)),
    active: () => vm.runInContext("isInActiveCollectSession(1, 'comments')", context),
    advance: (ms) => { now += ms; },
    cachePage: (tabId, url) => { context.probeTabId = tabId; context.probeUrl = url; vm.runInContext('refreshPageType(probeTabId, probeUrl)', context); },
    progress,
  };
}

test('reports an unavailable page script and closes the failed collection session', async () => {
  const worker = createWorker(async () => { throw new Error('Receiving end does not exist'); });
  const response = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'comments' });
  assert.equal(response.ok, false);
  assert.equal(worker.active(), false);
});

test('creator list completion with no captured notes reports an error', async () => {
  const worker = createWorker();
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes' });
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes', scrolled: 0 }, { tab: { id: 1 } });
  const last = worker.progress.at(-1);
  assert.equal(last.stage, 'error');
  assert.match(last.message, /笔记/);
});

test('creator detail completion reports missing later-page details', async () => {
  const ids = ['1111111111111111', '2222222222222222', '3333333333333333'];
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: ids.map(noteId => ({ noteId })) }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async () => ({ addedCount: 1 }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 3, withDetail: true, visibleNoteIds: ids } });
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: ids.slice(0, 2).map(noteId => ({ noteId, desc: '正文', images: ['image'] })) }, { tab: { id: 1 } });
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes' }, { tab: { id: 1 } });
  const last = worker.progress.at(-1);
  assert.equal(last.stage, 'error');
  assert.match(last.message, /1.*详情/);
});

test('creator detail completion does not claim unconfirmed fields as complete', async () => {
  const id = '1111111111111111';
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [{ noteId: id }] }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async () => ({ addedCount: 1 }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 1, withDetail: true, visibleNoteIds: [id] } });
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [{ noteId: id, desc: '', images: [], detailAvailability: { description: false, images: false } }] }, { tab: { id: 1 } });
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes' }, { tab: { id: 1 } });
  assert.equal(worker.progress.at(-1).stage, 'error');
  assert.match(worker.progress.at(-1).message, /1.*正文或图片.*确认/);
});

test('creator details accept confirmed empty fields and preserve existing values for missing fields', async () => {
  const ids = ['1111111111111111', '2222222222222222'];
  const writes = [];
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: ids.map(noteId => ({ noteId })) }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, notes) => { writes.push(...notes); return { addedCount: notes.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, withDetail: true, visibleNoteIds: ids } });
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [
    { noteId: ids[0], desc: '', images: [], detailAvailability: { description: true, images: true } },
    { noteId: ids[1], desc: '', images: [], detailAvailability: { description: false, images: false } },
  ] }, { tab: { id: 1 } });
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes' }, { tab: { id: 1 } });
  const detail = writes.slice(-2);
  assert.equal(detail[0].desc, '');
  assert.equal(Object.hasOwn(detail[1], 'desc'), false);
  assert.equal(Object.hasOwn(detail[1], 'images'), false);
  assert.match(worker.progress.at(-1).message, /1.*正文或图片.*确认/);
});

test('creator completion waits for the detail write and respects a simultaneous stop', async () => {
  const id = '1111111111111111';
  let finishWrite;
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [{ noteId: id }] }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, notes) => notes[0].desc
      ? new Promise(resolve => { finishWrite = resolve; }) : { addedCount: 1 } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 1, withDetail: true, visibleNoteIds: [id] } });
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [{ noteId: id, desc: '正文' }] }, { tab: { id: 1 } });
  const done = worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes' }, { tab: { id: 1 } });
  assert.equal(worker.progress.some(message => message.stage === 'done'), false);
  await worker.send({ type: 'STOP_COLLECT', tabId: 1 });
  finishWrite({ addedCount: 1 });
  await done;
  assert.equal(worker.progress.some(message => message.stage === 'done'), false);
});

test('detail stage can obtain all notes admitted during pagination', async () => {
  const first = '1111111111111111';
  const later = '2222222222222222';
  const url = 'https://www.xiaohongshu.com/user/profile/creator1';
  const sender = { tab: { id: 1, url } };
  let creatorSessionId;
  const worker = createWorker(async (_tabId, message) => {
    if (message.type === 'ACTIVE_COLLECT') creatorSessionId = message.options.creatorSessionId;
  }, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [{ noteId: first }] }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async () => ({ addedCount: 1 }) },
  });
  worker.cachePage(1, url);
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, withDetail: true, visibleNoteIds: [first] } });
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', apiUrl: '/api/sns/web/v1/user_posted?user_id=creator1', data: [{ noteId: later }] }, { tab: { id: 1 } });
  const result = await worker.send({ type: 'SYNC_CREATOR_NOTE_CARDS', creatorSessionId, finishList: true }, sender);
  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(result.noteIds), [first, later]);
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', apiUrl: '/api/sns/web/v1/user_posted?user_id=creator1',
    data: [{ noteId: '3333333333333333' }] }, sender);
  const after = await worker.send({ type: 'SYNC_CREATOR_NOTE_CARDS', creatorSessionId }, sender);
  assert.deepEqual(Array.from(after.noteIds), [first, later]);
});

test('creator startup preserves visible card order even if an API response arrives first', async () => {
  const ids = ['1111111111111111', '2222222222222222', '3333333333333333'];
  const saved = [];
  const worker = createWorker(async () => {}, undefined, {
    tabData: { userNotesByUser: { creator1: ids.map(noteId => ({ noteId })) }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, notes) => { saved.push(...notes.map(n => n.noteId)); return { addedCount: notes.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const starting = worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 3, withDetail: true, visibleNoteIds: ids } });
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', apiUrl: '/api/sns/web/v1/user_posted?user_id=creator1', data: ids.slice().reverse().map(noteId => ({ noteId })) }, { tab: { id: 1 } });
  await starting;
  assert.deepEqual(saved, ids);
});

test('creator snapshot is announced only after the station write completes', async () => {
  let finishWrite;
  let written = false;
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [{ noteId: '1234567890123456', displayTitle: 'note' }] }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: () => new Promise(resolve => { finishWrite = () => { written = true; resolve({ addedCount: 1 }); }; }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  worker.progress.length = 0;
  const collecting = worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 20 } });
  await new Promise(resolve => setImmediate(resolve));
  const earlyUpdate = worker.progress.some(message => message.type === 'MID_STATION_UPDATE');
  finishWrite();
  await collecting;
  assert.equal(earlyUpdate, false, '写入完成之前不能通知界面读取中转站');
  assert.equal(written, true);
  assert.equal(worker.progress.some(message => message.type === 'MID_STATION_UPDATE'), true);
});

test('station updates reach the content scripts in Xiaohongshu tabs', async () => {
  const sent = [];
  const worker = createWorker(async (tabId, message) => { sent.push({ tabId, message }); },
    { id: 1, url: 'https://www.xiaohongshu.com/user/profile/creator1' }, {
      immediateTimers: true,
      tabData: { userNotesByUser: { creator1: [{ noteId: '1234567890123456' }] }, userProfiles: [], noteDetailList: [] },
      midStation: { addBatch: async () => ({ addedCount: 1 }) },
    });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  sent.length = 0;
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 20 } });
  assert.ok(sent.some(entry => entry.tabId === 1 && entry.message.type === 'MID_STATION_UPDATE'));
});

test('stopping a collection immediately closes its session', async () => {
  const worker = createWorker();
  const response = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'comments' });
  assert.equal(response.ok, true);
  assert.equal(worker.active(), true);
  await worker.send({ type: 'STOP_COLLECT', tabId: 1 });
  assert.equal(worker.active(), false);
});

test('rejects an unknown collection target', async () => {
  const worker = createWorker();
  const response = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'unknown' });
  assert.equal(response.ok, false);
});

test('an empty visible search result cannot export cached notes from another filter', async () => {
  let written = 0;
  const worker = createWorker(async () => {}, undefined, {
    tabData: { noteList: [{ noteId: '1111111111111111' }] },
    midStation: { addBatch: async (_type, items) => { written += items.length; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/search_result?keyword=test');
  const response = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'page-notes', options: { visibleNoteIds: [] } });
  assert.equal(response.ok, false);
  assert.equal(written, 0);
});

test('search collection reports an error when current cards are absent from captured data', async () => {
  const worker = createWorker(async () => {}, undefined, {
    tabData: { noteList: [{ noteId: '1111111111111111' }] },
    midStation: { addBatch: async () => ({ addedCount: 1 }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/search_result?keyword=test');
  const response = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'page-notes', options: { visibleNoteIds: ['2222222222222222'] } });
  assert.equal(response.ok, false, '当前筛选结果未捕获时不应误报任务成功');
});

test('user search explicitly collects creator summaries through the station', async () => {
  let captured;
  const worker = createWorker(async () => {}, undefined, {
    midStation: { addBatch: async (type, items) => { captured = { type, items }; return { addedCount: items.length }; } },
  });
  const response = await worker.send({ type: 'ACTIVE_COLLECT', target: 'search-creators', options: {
    creators: [{ userId: '1234567890123456', nickname: '小明', fansCount: '1.3万', source: 'search-user-card' }],
  } }, { tab: { id: 1, url: 'https://www.xiaohongshu.com/search_result?keyword=test' } });
  assert.equal(response.ok, true);
  assert.equal(response.processed, 1);
  assert.equal(captured.type, 'creator');
  assert.equal(captured.items[0].userId, '1234567890123456');
});

test('user search rejects an empty result or an unrelated page', async () => {
  let writes = 0;
  const worker = createWorker(async () => {}, undefined, {
    midStation: { addBatch: async () => { writes++; return { addedCount: 1 }; } },
  });
  const empty = await worker.send({ type: 'ACTIVE_COLLECT', target: 'search-creators', options: { creators: [] } },
    { tab: { id: 1, url: 'https://www.xiaohongshu.com/search_result?keyword=test' } });
  const other = await worker.send({ type: 'ACTIVE_COLLECT', target: 'search-creators', options: { creators: [{ userId: '1234567890123456' }] } },
    { tab: { id: 1, url: 'https://www.xiaohongshu.com/explore' } });
  assert.equal(empty.ok, false);
  assert.equal(other.ok, false);
  assert.equal(writes, 0);
});

test('ongoing progress keeps a long collection alive without reviving stopped sessions', async () => {
  const worker = createWorker();
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'comments' });
  worker.advance(4 * 60 * 1000);
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'scroll', target: 'comments' }, { tab: { id: 1 } });
  worker.advance(4 * 60 * 1000);
  assert.equal(worker.active(), true, '有进度的长任务不应在启动五分钟后失效');
  await worker.send({ type: 'STOP_COLLECT', tabId: 1 });
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'scroll', target: 'comments' }, { tab: { id: 1 } });
  assert.equal(worker.active(), false, '停止后迟到的进度不能恢复会话');
});

test('an idle or unrelated collection progress cannot extend a session', async () => {
  const worker = createWorker();
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'comments' });
  worker.advance(4 * 60 * 1000);
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'scroll', target: 'creator-notes' }, { tab: { id: 1 } });
  worker.advance(2 * 60 * 1000);
  assert.equal(worker.active(), false);
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'scroll', target: 'comments' }, { tab: { id: 1 } });
  assert.equal(worker.active(), false, '过期会话不能被迟到的进度恢复');
});

test('page scripts identify their own tab while the side panel identifies the active tab', async () => {
  const worker = createWorker(async () => {}, { id: 2, url: 'https://example.com/' });
  const page = await worker.send({ type: 'GET_PAGE_TYPE' }, {
    tab: { id: 1, url: 'https://www.xiaohongshu.com/explore' },
  });
  assert.equal(page.tabId, 1);
  assert.equal(page.pageType, 'empty-page');
  const sidepanel = await worker.send({ type: 'GET_PAGE_TYPE' });
  assert.equal(sidepanel.tabId, 2);
  assert.equal(sidepanel.pageType, 'unsupported');
});

test('page type request reconciles a stale cache after navigation', async () => {
  const worker = createWorker();
  worker.cachePage(1, 'https://www.xiaohongshu.com/explore');
  const result = await worker.send({ type: 'GET_PAGE_TYPE' }, {
    tab: { id: 1, url: 'https://www.xiaohongshu.com/search_result?keyword=test&type=51' },
  });
  assert.equal(result.pageType, 'search-page');
  assert.equal(result.context.searchKeyword, 'test');
});

test('creator notes with details starts the detail task even when the snapshot meets the limit', async () => {
  const sent = [];
  const notes = [{ noteId: '1111111111111111' }, { noteId: '2222222222222222' }];
  const worker = createWorker(async (_tabId, message) => { sent.push(message); }, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: notes }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, items) => ({ addedCount: items.length }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const result = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, withDetail: true, visibleNoteIds: notes.map(n => n.noteId) } });
  assert.equal(result.alreadyReached, false);
  assert.ok(sent.some(message => message.type === 'ACTIVE_COLLECT'), '必须启动逐篇详情采集');
});

test('creator collection counts admitted notes and admits later pages for the same creator', async () => {
  const sent = [];
  const written = [];
  const first = { noteId: '1111111111111111' };
  const second = { noteId: '2222222222222222' };
  const worker = createWorker(async (_tabId, message) => { sent.push(message); }, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [first, second] }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, items) => { written.push(...items); return { addedCount: items.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const result = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, visibleNoteIds: [first.noteId] } });
  assert.equal(result.alreadyReached, false, '缓存数量不代表本次成功采集数量');
  assert.ok(sent.some(message => message.type === 'ACTIVE_COLLECT'));
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', data: [first, second], apiUrl: 'https://www.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=creator1' }, { tab: { id: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written.map(item => item.noteId), [first.noteId, second.noteId]);
});

test('duplicate creator notes in a pagination response do not consume the remaining quota', async () => {
  const notes = Array.from({ length: 50 }, (_, i) => ({ noteId: String(i + 1).padStart(16, '0') }));
  const saved = new Set();
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: notes.slice(0, 48) } },
    midStation: { addBatch: async (_type, items) => { for (const item of items) saved.add(item.noteId); } },
  });
  const sender = { tab: { id: 1 } };
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options: { count: 50 } }, sender);
  await worker.send({
    type: 'XHS_DATA', apiType: 'userNotes', apiUrl: '/api/sns/web/v1/user_posted?user_id=creator1',
    data: [notes[48], notes[48], notes[49]],
  }, sender);
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes' }, sender);
  assert.equal(saved.size, 50);
});

test('creator notes revealed by scrolling enter the session without a new API response', async () => {
  const url = 'https://www.xiaohongshu.com/user/profile/creator1';
  const notes = Array.from({ length: 46 }, (_, i) => ({ noteId: String(i + 1).padStart(24, '0') }));
  const initial = notes.slice(0, 30);
  const saved = new Map();
  const sent = [];
  const worker = createWorker(async (_tabId, message) => sent.push(message), undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: notes.slice(0, 32) } },
    midStation: { addBatch: async (_type, items) => {
      for (const item of items) saved.set(item.noteId, { ...saved.get(item.noteId), ...item });
    } },
  });
  const sender = { tab: { id: 1, url } };
  worker.cachePage(1, url);
  await worker.send({
    type: 'ACTIVE_COLLECT', target: 'creator-notes', options: { count: 50, visibleNoteIds: initial.map(n => n.noteId) },
  }, sender);
  assert.equal(saved.size, 30);
  const { creatorSessionId } = sent.find(message => message.type === 'ACTIVE_COLLECT').options;
  const revealed = notes.slice(25).map(note => ({
    ...note, source: 'creator-card', displayTitle: '后来渲染的卡片', url: 'https://example.test/?token=private',
  }));
  const sync = { type: 'SYNC_CREATOR_NOTE_CARDS', creatorSessionId, cards: revealed };
  const wrongPage = { tab: { id: 1, url: 'https://www.xiaohongshu.com/user/profile/creator2' } };
  assert.equal((await worker.send(sync, wrongPage)).ok, false);
  assert.equal(saved.size, 30);
  const result = await worker.send(sync, sender);
  assert.equal(saved.size, 46);
  assert.equal(result.noteIds.length, 46);
  assert.equal(saved.get(notes[30].noteId).source, 'creator-notes');
  assert.equal(saved.get(notes[45].noteId).source, 'creator-card');
  assert.equal(Object.hasOwn(saved.get(notes[45].noteId), 'url'), false);
  await worker.send({
    type: 'XHS_DATA', apiType: 'userNotes', apiUrl: '/api/sns/web/v1/user_posted?user_id=creator1',
    data: [{ noteId: notes[45].noteId, cover: 'cover.jpg' }],
  }, sender);
  await worker.send({ type: 'COLLECT_PROGRESS', target: 'creator-notes', stage: 'done', creatorSessionId }, sender);
  assert.equal(saved.get(notes[45].noteId).cover, 'cover.jpg');
  assert.match(worker.progress.at(-1).message, /46\s*\/\s*50/);
});

test('creator completion reports the actual count when the page supplies fewer notes', async () => {
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [{ noteId: '1111111111111111' }] } },
    midStation: { addBatch: async () => {} },
  });
  const sender = { tab: { id: 1 } };
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options: { count: 50 } }, sender);
  await worker.send({ type: 'COLLECT_PROGRESS', stage: 'done', target: 'creator-notes', reason: 'list-stalled' }, sender);
  const progress = worker.progress.at(-1);
  assert.equal(progress.partial, true);
  assert.match(progress.message, /1\s*\/\s*50/);
});

test('creator responses arriving during startup cannot make the snapshot exceed the limit', async () => {
  const written = [];
  const notes = [1, 2, 3].map(n => ({ noteId: String(n).repeat(16) }));
  const worker = createWorker(async () => {}, undefined, {
    tabData: { userNotesByUser: { creator1: notes }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, items) => { written.push(...items); return { addedCount: items.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const collecting = worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, visibleNoteIds: notes.map(n => n.noteId) } });
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', data: notes.slice(0, 2), apiUrl: 'https://www.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=creator1' }, { tab: { id: 1 } });
  await collecting;
  assert.deepEqual(written.map(item => item.noteId), notes.slice(0, 2).map(item => item.noteId));
});

test('creator collection ignores other creators and unrelated cached details', async () => {
  const written = [];
  const first = { noteId: '1111111111111111' };
  const unrelated = { noteId: '3333333333333333' };
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: [first] }, userProfiles: [], noteDetailList: [unrelated] },
    midStation: { addBatch: async (_type, items) => { written.push(...items); return { addedCount: items.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 2, withDetail: true, visibleNoteIds: [first.noteId] } });
  await worker.send({ type: 'XHS_DATA', apiType: 'userNotes', data: [unrelated], apiUrl: 'https://www.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=creator2' }, { tab: { id: 1 } });
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [unrelated] }, { tab: { id: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written.map(item => item.noteId), [first.noteId]);
});

test('keyword collection uses the search input and matching intercepted request rather than the page URL', async () => {
  let captured;
  const worker = createWorker(async (_tabId, msg) => msg.type === 'GET_SEARCH_KEYWORD' ? { keyword: '咖啡豆' } : undefined, undefined, {
    midStation: { addItem: async (type, raw) => { captured = { type, raw }; return { added: true }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/search_result?keyword=咖啡');
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡豆', data: ['咖啡豆推荐'] }, { tab: { id: 1 } });
  const result = await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 });
  assert.equal(result.ok, true);
  assert.equal(captured.raw.sourceKeyword, '咖啡豆');
  assert.equal(captured.raw.keywords[0], '咖啡豆推荐');
});

test('keyword collection rejects stale or unidentified suggestions with an actionable error', async () => {
  let writes = 0;
  const worker = createWorker(async (_tabId, msg) => msg.type === 'GET_SEARCH_KEYWORD' ? { keyword: '咖啡豆' } : undefined, undefined, {
    midStation: { addItem: async () => { writes++; return { added: true }; } },
  });
  for (const apiUrl of ['https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡', 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend']) {
    await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl, data: ['咖啡推荐'] }, { tab: { id: 1 } });
    const result = await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 });
    assert.equal(result.ok, false);
    assert.match(result.error, /下拉|搜索/);
  }
  assert.equal(writes, 0);
});

test('keyword collection rejects a changed search input during the button refresh delay', async () => {
  let writes = 0;
  const worker = createWorker(async (_tabId, msg) => msg.type === 'GET_SEARCH_KEYWORD' ? { keyword: '咖啡杯' } : undefined, undefined, {
    midStation: { addItem: async () => { writes++; return { added: true }; } },
  });
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡杯', data: ['咖啡杯推荐'] }, { tab: { id: 1 } });
  const result = await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1, options: { searchKeyword: '咖啡豆' } });
  assert.equal(result.ok, false);
  assert.equal(writes, 0);
});

test('keyword collection reports unavailable or empty search input without writing', async () => {
  let writes = 0;
  for (const sendToTab of [async () => { throw new Error('Receiving end does not exist'); }, async () => ({ keyword: '  ' })]) {
    const worker = createWorker(sendToTab, undefined, { midStation: { addItem: async () => { writes++; return { added: true }; } } });
    const result = await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 });
    assert.equal(result.ok, false);
    assert.match(result.error, /搜索框/);
  }
  assert.equal(writes, 0);
});

test('keyword candidates cannot leak between tabs or from a late unrelated response', async () => {
  let writes = 0;
  const worker = createWorker(async () => ({ keyword: '咖啡豆' }), undefined, { midStation: { addItem: async () => { writes++; return { added: true }; } } });
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡豆', data: ['咖啡豆推荐'] }, { tab: { id: 2 } });
  assert.equal((await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 })).ok, false);
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡豆', data: ['咖啡豆推荐'] }, { tab: { id: 1 } });
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: 'https://edith.xiaohongshu.com/api/sns/web/v1/search/recommend?keyword=咖啡', data: ['咖啡推荐'] }, { tab: { id: 1 } });
  assert.equal((await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 })).ok, false);
  assert.equal(writes, 0);
});

test('keyword collection recognizes a relative intercepted request URL', async () => {
  let captured;
  const worker = createWorker(async () => ({ keyword: '咖啡豆' }), undefined, { midStation: { addItem: async (_type, raw) => { captured = raw; return { added: true }; } } });
  await worker.send({ type: 'XHS_DATA', apiType: 'searchSuggest', apiUrl: '/api/sns/web/v1/search/recommend?keyword=咖啡豆', data: ['咖啡豆推荐'] }, { tab: { id: 1, url: 'https://www.xiaohongshu.com/search_result?keyword=咖啡' } });
  const result = await worker.send({ type: 'ACTIVE_COLLECT', target: 'keyword', tabId: 1 });
  assert.equal(result.ok, true);
  assert.equal(captured.sourceKeyword, '咖啡豆');
});

test('creator snapshot fills missing cached notes from visible card summaries', async () => {
  const written = [];
  const ids = [1, 2, 3].map(n => String(n).repeat(16));
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    tabData: { userNotesByUser: { creator1: ids.slice(0, 2).map(noteId => ({ noteId, displayTitle: 'API title' })) }, userProfiles: [], noteDetailList: [] },
    midStation: { addBatch: async (_type, items) => { written.push(...items); return { addedCount: items.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 3, visibleNoteIds: ids, visibleNoteCards: ids.map((noteId, i) => ({ noteId, displayTitle: `card ${i}`, likedCount: '12', authorNickname: 'creator', source: 'creator-card' })) } });
  assert.deepEqual(written.map(item => item.noteId), ids);
  assert.equal(written[0].displayTitle, 'API title');
  assert.equal(written[2].displayTitle, 'card 2');
  assert.equal(written[2].source, 'creator-card');
  assert.equal(written[2].authorNickname, 'creator');
});

test('creator cards can be collected without a cached API response and later receive detail', async () => {
  const written = [];
  const noteId = '1111111111111111';
  const worker = createWorker(async () => {}, undefined, {
    immediateTimers: true,
    midStation: { addBatch: async (_type, items) => { written.push(...items); return { addedCount: items.length }; } },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const result = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 1, withDetail: true, visibleNoteIds: [noteId], visibleNoteCards: [{ noteId, displayTitle: 'card', source: 'creator-card' }] } });
  assert.equal(result.ok, true);
  await worker.send({ type: 'XHS_DATA', apiType: 'noteDetailList', data: [{ noteId, desc: '正文' }] }, { tab: { id: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(written[0].displayTitle, 'card');
  assert.equal(written[1].desc, '正文');
});

test('creator card snapshot that meets the limit completes without waiting for an API cache', async () => {
  const sent = [];
  const noteId = '1111111111111111';
  const worker = createWorker(async (_tabId, message) => { sent.push(message); }, undefined, {
    immediateTimers: true,
    midStation: { addBatch: async (_type, items) => ({ addedCount: items.length }) },
  });
  worker.cachePage(1, 'https://www.xiaohongshu.com/user/profile/creator1');
  const result = await worker.send({ type: 'ACTIVE_COLLECT', tabId: 1, target: 'creator-notes', options: { count: 1, visibleNoteIds: [noteId], visibleNoteCards: [{ noteId, displayTitle: 'card', source: 'creator-card' }] } });
  assert.equal(result.alreadyReached, true);
  assert.equal(sent.some(message => message.type === 'ACTIVE_COLLECT'), false);
});
