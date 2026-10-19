import test from 'node:test';
import assert from 'node:assert/strict';

// 実ブラウザーではなく、イベントとDOMの最小モデルで操作の競合を検証する。
class Element {
  children = [];
  handlers = new Map();
  dataset = {};
  textValue = '';
  get textContent() { return this.textValue + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.textValue = value; this.children = []; }
  disabled = false;
  hidden = false;
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; this.textValue = ''; }
  addEventListener(name, handler) { this.handlers.set(name, handler); }
  querySelectorAll() { return this.children.flatMap((child) => [child, ...child.querySelectorAll()]).filter((child) => child.type === 'radio'); }
  fire(name = 'click') { return this.handlers.get(name)?.(); }
}

async function waitUntil(predicate) {
  for (let count = 0; count < 200; count += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('画面の処理が完了しませんでした。');
}

test('UI: 二重クリック、最新宛先の再確認、失敗表示と再試行、保存制御', async (context) => {
  const original = { id: 101, name: 'Original', email: 'original@example.com', role: 'end-user' };
  const target = { id: 102, name: 'Target', email: 'target@example.com', role: 'end-user' };
  const existing = { id: 103, name: 'Existing', email: 'existing@example.com', role: 'end-user' };
  const elements = Object.fromEntries(['refresh', 'current', 'candidates', 'preview', 'apply', 'repair', 'status', 'app-version'].map((id) => [id, new Element()]));
  const eventHandlers = new Map();
  const state = { requester: original, emailCcs: [] };
  const calls = [];
  let resumeSet;
  let hasFailed = false;
  const client = {
    on(name, handler) { eventHandlers.set(name, handler); },
    async get(paths) { return paths === 'colorScheme' ? { colorScheme: 'light' } : { 'ticket.id': 1001, 'ticket.requester': state.requester, 'ticket.emailCcs': structuredClone(state.emailCcs) }; },
    async metadata() { return { version: '1.0.3' }; },
    async request(options) {
      if (options.url.includes('comments.json')) return { comments: [{ public: false, author_id: 102, created_at: '2026-01-01' }], meta: { has_more: false } };
      if (options.url.includes('show_many')) return { users: [target] };
      return { user: target };
    },
    async set(path, value) {
      calls.push([path, value]);
      await new Promise((resolve) => { resumeSet = resolve; });
      state.requester = target;
      return {};
    },
    async invoke(path, value) {
      if (path === 'resize') return {};
      calls.push([path, value]);
      if (value.id === 101 && !hasFailed) { hasFailed = true; throw new Error('顧客の秘密本文 raw@example.com'); }
      if (path.endsWith('.add')) state.emailCcs.push(value.id === 101 ? original : existing);
      return {};
    }
  };
  globalThis.document = { getElementById: (id) => elements[id], createElement: () => new Element(), body: { scrollHeight: 400 }, documentElement: new Element() };
  globalThis.ZAFClient = { init: () => client };
  globalThis.ResizeObserver = class { observe() {} };
  context.after(() => { delete globalThis.document; delete globalThis.ZAFClient; delete globalThis.ResizeObserver; });
  await import('../assets/main.js');
  await waitUntil(() => elements.candidates.children.length === 1 && !elements.refresh.disabled);
  assert.equal(elements['app-version'].textContent, 'v1.0.3');
  assert.equal(document.documentElement.dataset.colorScheme, 'light');
  eventHandlers.get('colorScheme.changed')('dark');
  assert.equal(document.documentElement.dataset.colorScheme, 'dark');
  assert.match(elements.candidates.textContent, /2026\/01\/01 \d{2}:\d{2}:\d{2}/);
  assert.equal(eventHandlers.get('ticket.save')(), true);
  elements.candidates.children[0].children[0].fire('change');
  assert.equal(elements.apply.disabled, false);
  state.emailCcs = [existing];
  await elements.apply.fire();
  assert.equal(calls.length, 0);
  assert.match(elements.status.textContent, /もう一度/);
  assert.match(elements.preview.textContent, /existing@example.com/);
  const operation = elements.apply.fire();
  await waitUntil(() => Boolean(resumeSet));
  assert.equal(elements.apply.disabled, true);
  assert.equal(typeof eventHandlers.get('ticket.save')(), 'string');
  await elements.apply.fire();
  assert.equal(calls.filter(([path]) => path === 'ticket.requester').length, 1);
  resumeSet();
  await operation;
  assert.equal(elements.status.dataset.kind, 'error');
  assert.ok(!elements.status.textContent.includes('raw@example.com'));
  assert.match(elements.current.textContent, /target@example.com/);
  assert.equal(elements.repair.hidden, false);
  assert.equal(typeof eventHandlers.get('ticket.save')(), 'string');
  await elements.repair.fire();
  assert.equal(elements.status.dataset.kind, 'success');
  assert.equal(elements.repair.hidden, true);
  assert.equal(eventHandlers.get('ticket.save')(), true);
  assert.equal(calls.filter(([path]) => path === 'ticket.requester').length, 1);
  assert.deepEqual(state.emailCcs.map((user) => user.id).sort(), [101, 103]);

  // 一時的な反映不一致なら、ユーザーがもう一度クリックしなくても完了する。
  state.requester = original;
  state.emailCcs = [existing];
  await elements.refresh.fire();
  elements.candidates.children[0].children[0].fire('change');
  let originalAddCount = 0;
  client.set = async () => { state.requester = target; return {}; };
  client.invoke = async (path, value) => {
    if (path === 'resize') return {};
    if (path.endsWith('.add') && value.id === 101 && ++originalAddCount > 1) state.emailCcs.push(original);
    return {};
  };
  await elements.apply.fire();
  assert.equal(originalAddCount, 2);
  assert.equal(elements.status.dataset.kind, 'success');
  assert.equal(elements.repair.hidden, true);
  assert.equal(eventHandlers.get('ticket.save')(), true);
  assert.deepEqual(state.emailCcs.map((user) => user.id).sort(), [101, 103]);
});
