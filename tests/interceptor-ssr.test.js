const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const interceptorSource = fs.readFileSync(
  path.join(__dirname, '..', 'content', 'interceptor.js'),
  'utf8',
);

test('captures the initial feed before the page clears __INITIAL_STATE__', () => {
  let onDomContentLoaded = null;
  const timers = [];
  const messages = [];
  const location = {
    href: 'https://www.xiaohongshu.com/explore',
    origin: 'https://www.xiaohongshu.com',
  };
  const window = {
    fetch() {},
    location,
    postMessage(message) { messages.push(message); },
  };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function open() {};
  XMLHttpRequest.prototype.send = function send() {};

  const context = {
    console: { log() {}, warn() {} },
    document: {
      readyState: 'loading',
      documentElement: {},
      addEventListener(type, listener) {
        if (type === 'DOMContentLoaded') onDomContentLoaded = listener;
      },
      querySelector() { return null; },
    },
    location,
    MutationObserver: class MutationObserver {
      constructor() {}
      observe() {}
    },
    setTimeout(callback) { timers.push(callback); },
    window,
    XMLHttpRequest,
  };

  vm.runInNewContext(interceptorSource, context);
  window.__INITIAL_STATE__ = {
    feed: {
      feeds: [{
        id: '6a41ef720000000011017abc',
        modelType: 'note',
        noteCard: { displayTitle: '首屏笔记' },
      }],
    },
    user: {},
  };

  assert.equal(typeof onDomContentLoaded, 'function');
  onDomContentLoaded();
  delete window.__INITIAL_STATE__;
  while (timers.length) timers.shift()();

  const feedMessage = messages.find(message => (
    message.type === 'API_INTERCEPTED'
      && message.payload?.apiType === 'noteList'
  ));
  assert.ok(feedMessage, 'DOMContentLoaded 时应同步保存仍存在的首屏 feed');
  assert.equal(feedMessage.payload.data.length, 1);
});
