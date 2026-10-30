const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const interceptorSource = fs.readFileSync(
  path.join(__dirname, '..', 'content', 'interceptor.js'),
  'utf8',
);
const extractorSource = fs.readFileSync(path.join(__dirname, '..', 'content', 'extractor.js'), 'utf8');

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
    addEventListener() {},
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

test('captures creator notes even if hydration clears the initial state before DOMContentLoaded', () => {
  let onDomContentLoaded;
  const messages = [];
  const location = { href: 'https://www.xiaohongshu.com/user/profile/creator1', origin: 'https://www.xiaohongshu.com' };
  const window = { fetch() {}, location, addEventListener() {}, postMessage(message) { messages.push(message); } };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function open() {};
  XMLHttpRequest.prototype.send = function send() {};
  const context = {
    console: { log() {}, warn() {} }, location, window, XMLHttpRequest,
    document: { readyState: 'loading', documentElement: {}, addEventListener(_type, listener) { onDomContentLoaded = listener; }, querySelector() { return null; } },
    MutationObserver: class { observe() {} },
    setTimeout() {},
  };
  vm.runInNewContext(interceptorSource, context);
  window.__INITIAL_STATE__ = {
    user: {
      userPageData: { basicInfo: { userId: 'creator1', nickname: 'creator' } },
      notes: [[{ id: '1234567890123456', noteCard: { displayTitle: 'note' } }], [], []],
    },
  };
  delete window.__INITIAL_STATE__;
  onDomContentLoaded();
  const notes = messages.find(message => message.payload?.apiType === 'userNotes');
  assert.ok(notes, '首屏状态清除前应捕获博主笔记');
  assert.equal(notes.payload.data.data.notes.length, 1);
});

test('replays early SSR notes when the extractor registers after initial state assignment', () => {
  const listeners = [];
  const forwarded = [];
  const location = { href: 'https://www.xiaohongshu.com/user/profile/creator1', origin: 'https://www.xiaohongshu.com' };
  const window = {
    location, fetch() {},
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
    postMessage(data) { for (const listener of [...listeners]) listener({ data, origin: location.origin, source: window }); },
  };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function open() {};
  XMLHttpRequest.prototype.send = function send() {};
  const document = { readyState: 'loading', documentElement: {}, addEventListener() {}, querySelector() { return null; } };
  class MutationObserver { observe() {} disconnect() {} }
  const shared = { console: { log() {}, warn() {} }, location, window, document, MutationObserver, setTimeout() {}, XMLHttpRequest };
  vm.runInNewContext(interceptorSource, shared);
  window.__INITIAL_STATE__ = {
    user: {
      userPageData: { basicInfo: { userId: 'creator1', nickname: 'creator' } },
      notes: [[{ id: '1234567890123456', noteCard: { displayTitle: 'note' } }]],
    },
  };
  delete window.__INITIAL_STATE__;
  class ProcessorFactory { register() {} get() { return { parse(data) { return data; } }; } }
  class Processor {}
  const chrome = { runtime: { sendMessage(message, callback) { forwarded.push(message); callback(); } } };
  vm.runInNewContext(extractorSource, {
    ...shared, chrome, ProcessorFactory,
    SearchSuggestProcessor: Processor, NoteListProcessor: Processor, UserProfileProcessor: Processor,
    UserNotesProcessor: Processor, NoteDetailProcessor: Processor, CommentsProcessor: Processor,
  });
  assert.ok(forwarded.some(message => message.apiType === 'userNotes'), 'extractor 就绪后应收到首屏笔记');
});
