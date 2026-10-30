const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.classList = { values: new Set(), add: name => this.classList.values.add(name), remove: name => this.classList.values.delete(name) };
    this.handlers = {};
    this.textContent = '';
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); }
  setAttribute() {}
  addEventListener(type, handler) { this.handlers[type] = handler; }
}

function createPanel() {
  const messages = [];
  const pageCallbacks = [];
  const document = { readyState: 'loading', addEventListener() {}, createElement: tag => new Element(tag) };
  const chrome = { runtime: { sendMessage(message, cb) {
    messages.push(message);
    if (message.type === 'GET_PAGE_TYPE') pageCallbacks.push(cb);
    else cb({ ok: true });
  } } };
  const source = fs.readFileSync('sidepanel/sidepanel.js', 'utf8').replace(
    "  if (document.readyState === 'loading') {",
    "  renderStatusBar = () => {}; renderListTopActions = () => {};\n  globalThis.testPanel = { state, dom, handleCollectProgress, renderConsoleArea, syncActivePage, handlePortMessage };\n  if (document.readyState === 'loading') {",
  );
  const context = { document, chrome, console, setTimeout, clearTimeout };
  vm.runInNewContext(source, context);
  const panel = context.testPanel;
  panel.dom.consoleArea = new Element('section');
  panel.state.currentPage = { type: 'note-detail', context: {}, tabId: 12 };
  return { ...panel, messages, pageCallbacks };
}

test('a creator detail task shows progress and stops the source tab after navigation to a note', async () => {
  const panel = createPanel();
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'detail-progress', detailScrolled: 3, detailTotal: 35, _fromTabId: 12 });
  const row = panel.dom.consoleArea.children[0].children[1];
  assert.equal(row.children[0].textContent, '详情阶段：3 / 35 篇');
  assert.equal(row.children[1].textContent, '停止采集');
  await row.children[1].handlers.click();
  assert.deepEqual(JSON.parse(JSON.stringify(panel.messages)), [{ type: 'STOP_COLLECT', tabId: 12 }]);
  assert.equal(panel.dom.consoleArea.children[0].children[1].children[1].disabled, true);
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'stopped', _fromTabId: 12 });
  assert.ok(panel.dom.consoleArea.classList.values.has('hidden'));
});

test('progress from another tab does not replace the current task or stop the wrong tab', async () => {
  const panel = createPanel();
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'scroll', scrolled: 2, _fromTabId: 12 });
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'detail-progress', detailScrolled: 8, detailTotal: 10, _fromTabId: 99 });
  const row = panel.dom.consoleArea.children[0].children[1];
  assert.equal(row.children[0].textContent, '列表阶段：已滚动 2 次');
  await row.children[1].handlers.click();
  assert.equal(panel.messages[0].tabId, 12);
});

test('page changes resolve the active tab and ignore stale async results', async () => {
  const panel = createPanel();
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'detail-progress', detailScrolled: 1, detailTotal: 3, _fromTabId: 12 });
  panel.handleCollectProgress({ target: 'creator-notes', stage: 'detail-progress', detailScrolled: 8, detailTotal: 10, _fromTabId: 99 });
  const oldQuery = panel.syncActivePage();
  const newQuery = panel.syncActivePage();
  panel.pageCallbacks[1]({ tabId: 99, pageType: 'profile', context: {} });
  await newQuery;
  panel.pageCallbacks[0]({ tabId: 12, pageType: 'profile', context: {} });
  await oldQuery;
  assert.equal(panel.state.currentPage.tabId, 99);
  const row = panel.dom.consoleArea.children[0].children[1];
  assert.equal(row.children[0].textContent, '详情阶段：8 / 10 篇');
  await row.children[1].handlers.click();
  assert.equal(panel.messages.at(-1).tabId, 99);
  panel.handlePortMessage({ type: 'PAGE_TYPE_CHANGED', tabId: 12, pageType: 'profile' });
  panel.pageCallbacks[2]({ tabId: 99, pageType: 'profile', context: {} });
  await Promise.resolve();
  assert.equal(panel.state.currentPage.tabId, 99);
});
