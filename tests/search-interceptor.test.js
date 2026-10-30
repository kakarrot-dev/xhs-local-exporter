const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'content', 'interceptor.js'), 'utf8');

test('observes the page search v2 response as a note list', async () => {
  const messages = [];
  const location = { href: 'https://www.xiaohongshu.com/search_result?keyword=test', origin: 'https://www.xiaohongshu.com' };
  const data = { data: { items: [] } };
  const window = {
    location,
    fetch: async () => ({ clone: () => ({ json: async () => data }) }),
    addEventListener() {}, postMessage(message) { messages.push(message); },
  };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function() {};
  XMLHttpRequest.prototype.send = function() {};
  vm.runInNewContext(source, {
    window, location, XMLHttpRequest,
    document: { readyState: 'loading', documentElement: {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    console: { log() {}, warn() {} }, setTimeout() {},
  });
  await window.fetch('https://so.xiaohongshu.com/api/sns/web/v2/search/notes');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(messages.some(message => message.payload?.apiType === 'noteList' && message.payload.data === data));
});
