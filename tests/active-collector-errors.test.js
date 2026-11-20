const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'content', 'active-collector.js'), 'utf8');

function runCollector(document, options, afterInit = () => {}) {
  const messages = [];
  let listener;
  const window = { innerHeight: 800, scrollBy() {} };
  const context = {
    console: { log() {}, warn() {} }, document, window, URL,
    getComputedStyle() { return { visibility: 'visible' }; },
    location: { href: 'https://www.xiaohongshu.com/user/profile/test' },
    setTimeout(callback) { callback(); },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } }, sendMessage(message, callback) {
      messages.push(message);
      const anchors = message.type === 'SYNC_CREATOR_NOTE_CARDS' && !options.sessionNoteIds
        ? document.querySelectorAll('a[href*="/explore/"], a[href*="/search_result/"], a[href*="/user/profile/"]') : [];
      const ids = Array.from(anchors).filter(a => a.getClientRects?.().length).map(a => a.getAttribute('href').split('/').pop());
      callback(message.type === 'SYNC_CREATOR_NOTE_CARDS' ? { ok: true, noteIds: options.sessionNoteIds || [...new Set(ids)] } : undefined);
    } } },
  };
  vm.runInNewContext(source, context);
  afterInit(window, context);
  listener({ type: 'ACTIVE_COLLECT', target: 'creator-notes', options }, {}, () => {});
  return new Promise(resolve => setImmediate(() => resolve(messages)));
}

test('an unexpected collection error is the only terminal event', async () => {
  const document = {
    querySelector() { return null; }, querySelectorAll() { return []; },
    documentElement: { get scrollHeight() { throw new Error('scroll failed'); } }, body: {},
  };
  const messages = await runCollector(document, { count: 1 });
  assert.deepEqual(messages.filter(m => ['done', 'stopped', 'error'].includes(m.stage)).map(m => m.stage), ['error']);
});

test('creator profile cards can be identified and opened in the detail phase', async () => {
  let clicked = 0;
  let hiddenClicked = 0;
  const hidden = {
    getAttribute() { return '/user/profile/test/1234567890123456'; },
    getClientRects() { return []; },
    closest() { return null; }, parentElement: null,
    click() { hiddenClicked++; },
  };
  const anchor = {
    getAttribute() { return '/user/profile/test/1234567890123456'; },
    getClientRects() { return [{}]; },
    closest() { return null; }, parentElement: null,
    click() { clicked++; },
  };
  const unrelated = {
    getAttribute() { return '/user/profile/another/9999999999999999'; },
    closest() { return null; }, parentElement: null,
  };
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) { return selector.includes('/user/profile/') ? [hidden, anchor, unrelated] : []; },
    documentElement: {}, body: { textContent: '' },
  };
  let visibleIds;
  const messages = await runCollector(document, { count: 1, withDetail: true }, window => {
    visibleIds = Array.from(window.__xhsHelperCollectFeedNoteIds(0));
  });
  assert.deepEqual(visibleIds, ['1234567890123456']);
  assert.equal(clicked, 1);
  assert.equal(hiddenClicked, 0);
  assert.equal(messages.some(m => m.stage === 'detail-progress'), true);
});

test('creator visible cards provide their public list summary without link parameters', async () => {
  const nodes = {
    '.footer .title': { textContent: '普通笔记标题' },
    '.author-wrapper .author .name': { textContent: '博主名字' },
    '.like-wrapper .count': { textContent: '1.2万' },
  };
  const card = { querySelector(selector) { return nodes[selector] || null; }, querySelectorAll() { return []; } };
  const anchor = {
    getAttribute() { return '/user/profile/test/1234567890123456?xsec_token=secret'; },
    getClientRects() { return [{}]; }, closest() { return card; },
  };
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) { return selector.includes('/user/profile/') ? [anchor] : []; },
    documentElement: { scrollHeight: 0 }, body: { textContent: '' },
  };
  let cards;
  await runCollector(document, { count: 1 }, window => {
    cards = JSON.parse(JSON.stringify(window.__xhsHelperCollectFeedNoteCards(0)));
  });
  assert.deepEqual(cards, [{
    noteId: '1234567890123456', displayValue: '', displayTitle: '普通笔记标题',
    likedCount: '1.2万', authorNickname: '博主名字', source: 'creator-card',
  }]);
  assert.equal(JSON.stringify(cards).includes('secret'), false);
});

test('creator detail collection ignores hidden cards before applying the requested count', async () => {
  const clicked = [];
  const makeAnchor = (id, visible) => ({
    getAttribute() { return `/user/profile/test/${id}`; },
    getClientRects() { return visible ? [{}] : []; },
    click() { clicked.push(id); },
  });
  const anchors = [makeAnchor('1111111111111111', false), makeAnchor('2222222222222222', true)];
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) { return selector.includes('/user/profile/') ? anchors : []; },
    documentElement: {}, body: { textContent: '' },
  };
  const messages = await runCollector(document, { count: 1, withDetail: true });
  assert.deepEqual(clicked, ['2222222222222222']);
  assert.equal(messages.some(m => m.stage === 'detail-skip'), false);
});

test('creator detail phase returns to the top and follows session ids across virtualized pages', async () => {
  const ids = ['1111111111111111', '2222222222222222'];
  const clicked = [];
  let currentWindow;
  const anchors = ids.map(id => ({
    getAttribute() { return `/user/profile/test/${id}`; },
    getClientRects() { return [{}]; },
    click() { clicked.push(id); },
  }));
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (!selector.includes('/user/profile/')) return [];
      return [currentWindow.scrollY < 500 ? anchors[0] : anchors[1]];
    },
    documentElement: { scrollHeight: 1400 }, body: { textContent: '' },
  };
  const messages = await runCollector(document, { count: 2, withDetail: true, sessionNoteIds: ids }, window => {
    currentWindow = window;
    window.scrollY = 0;
    window.scrollBy = () => { window.scrollY = 600; };
    window.scrollTo = () => { window.scrollY = 0; };
  });
  assert.deepEqual(clicked, ids);
  assert.equal(messages.some(m => m.stage === 'detail-skip'), false);
});

test('unlabelled numbers in the profile do not limit creator collection', async () => {
  const clicked = [];
  const anchors = ['1111111111111111', '2222222222222222'].map(id => ({
    getAttribute() { return `/user/profile/test/${id}`; },
    getClientRects() { return [{}]; },
    click() { clicked.push(id); },
  }));
  const unrelatedNumber = { children: [], textContent: '1', parentElement: { textContent: '1' } };
  const document = {
    querySelector(selector) { return selector === '.user-page' ? { querySelectorAll() { return [unrelatedNumber]; } } : null; },
    querySelectorAll(selector) { return selector.includes('/user/profile/') ? anchors : []; },
    documentElement: {}, body: { textContent: '' },
  };
  await runCollector(document, { count: 2, withDetail: true });
  assert.deepEqual(clicked, ['1111111111111111', '2222222222222222']);
});

test('creator collection does not declare the end while scrolling through a tall loaded page', async () => {
  const document = {
    querySelector() { return null; }, querySelectorAll() { return []; },
    documentElement: { scrollHeight: 4000 }, body: {},
  };
  let scrolled = 0;
  const messages = await runCollector(document, { count: 20 }, window => {
    window.scrollY = 0;
    window.scrollBy = ({ top }) => {
      window.scrollY = Math.min(3200, window.scrollY + top);
      scrolled++;
    };
  });
  assert.ok(scrolled >= 5, `stopped after ${scrolled} scrolls before reaching the bottom`);
  assert.equal(messages.at(-1).stage, 'done');
});

test('creator collection reaches 50 when pagination needs more than 16 scrolls', async () => {
  const ids = Array.from({ length: 50 }, (_, i) => String(i + 1).padStart(16, '0'));
  const accepted = ids.slice(0, 20);
  let height = 800 + 17 * 700;
  const document = {
    querySelector() { return null; }, querySelectorAll() { return []; },
    documentElement: { get scrollHeight() { return height; } }, body: {},
  };
  const messages = await runCollector(document, { count: 50, sessionNoteIds: accepted }, window => {
    window.scrollY = 0;
    window.scrollBy = ({ top }) => {
      window.scrollY = Math.min(height - window.innerHeight, window.scrollY + top);
      if (accepted.length === 20 && window.scrollY === height - window.innerHeight) {
        accepted.push(...ids.slice(20));
        height += 2000;
      }
    };
  });
  assert.equal(accepted.length, 50);
  assert.equal(messages.at(-1).stage, 'done');
  assert.equal(messages.at(-1).scrolled, 17);
});

test('creator detail collection waits for the profile route to return after closing', async () => {
  const clicked = [];
  let context;
  const ids = ['1111111111111111', '2222222222222222'];
  const anchors = ids.map(id => ({
    getAttribute() { return `/user/profile/test/${id}`; },
    getClientRects() { return [{}]; },
    click() { clicked.push(id); context.location.href = `https://www.xiaohongshu.com/explore/${id}`; },
  }));
  class CloseButton { click() {} }
  const close = new CloseButton();
  const document = {
    querySelector(selector) { return selector.includes('.close-circle') ? close : null; },
    querySelectorAll(selector) { return selector.includes('/user/profile/') ? anchors : []; },
    documentElement: {}, body: { textContent: '' },
  };
  await runCollector(document, { count: 2, withDetail: true }, (_window, collectorContext) => {
    context = collectorContext;
    context.HTMLElement = CloseButton;
    let closeTicks = 0;
    context.setTimeout = (callback, ms) => {
      if (ms === 400 && ++closeTicks % 2 === 0) context.location.href = 'https://www.xiaohongshu.com/user/profile/test';
      callback();
    };
  });
  assert.deepEqual(clicked, ids);
});

test('risk-control failure during the detail phase is not followed by stopped', async () => {
  const body = { textContent: '' };
  const anchor = {
    getAttribute() { return '/explore/1234567890123456'; },
    getClientRects() { return [{}]; },
    click() { body.textContent = '可疑访问'; },
  };
  const document = {
    querySelector(selector) { return selector.startsWith('a[href*="/explore/') ? anchor : null; },
    querySelectorAll(selector) { return selector.includes('a[href*="/explore/"]') ? [anchor] : []; },
    documentElement: {}, body,
  };
  const messages = await runCollector(document, { count: 1, withDetail: true });
  assert.ok(messages.some(m => m.stage === 'detail-progress'));
  assert.deepEqual(messages.filter(m => ['done', 'stopped', 'error'].includes(m.stage)).map(m => m.stage), ['error']);
});

test('search collection excludes cards hidden by a result-tab change', async () => {
  const makeAnchor = (id, visible) => ({
    getAttribute() { return `/search_result/${id}`; },
    getClientRects() { return visible ? [{}] : []; },
    closest() { return { querySelectorAll() { return []; } }; },
  });
  const document = {
    querySelector() { return null; },
    querySelectorAll(selector) {
      return selector.includes('/search_result/')
        ? [makeAnchor('1111111111111111', false), makeAnchor('2222222222222222', true)] : [];
    },
    documentElement: {}, body: {},
  };
  let ids;
  await runCollector(document, { count: 1 }, window => {
    ids = Array.from(window.__xhsHelperCollectFeedNoteIds(0));
  });
  assert.deepEqual(ids, ['2222222222222222']);
});

test('user search captures only visible public card fields and omits URL query data', async () => {
  const nodes = {
    'a[href*="/user/profile/"]': { getAttribute() { return '/user/profile/1234567890123456?xsec_token=secret'; } },
    '.user-name': { textContent: '小明' },
    '.user-desc': { textContent: '小红书号：hello' },
  };
  const card = {
    getClientRects() { return [{}]; },
    querySelector(selector) { return nodes[selector] || null; },
    querySelectorAll(selector) { return selector === '.user-desc-box' ? [{ textContent: '粉丝・1.3万' }, { textContent: '笔记・571' }] : []; },
  };
  const document = {
    querySelector(selector) { return selector === '.content-container .channel.active' ? { textContent: '用户' } : null; },
    querySelectorAll(selector) { return selector === '.user-list-item' ? [card] : []; },
    documentElement: {}, body: {},
  };
  let results;
  await runCollector(document, { count: 1 }, window => {
    results = JSON.parse(JSON.stringify(window.__xhsHelperCollectSearchCreators()));
  });
  assert.deepEqual(results, [{ userId: '1234567890123456', nickname: '小明', redId: 'hello', fansCount: '1.3万', noteCount: '571', source: 'search-user-card' }]);
  assert.equal(JSON.stringify(results).includes('secret'), false);
});
