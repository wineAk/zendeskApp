import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPlan, checkedResult, createPlan, loadCandidates, readState, selectCandidates } from '../assets/core.js';

// ID・メール・本文はすべてテスト用の架空値。
const original = { id: 101, name: 'Original', email: 'original@example.com', role: 'end-user' };
const target = { id: 102, name: 'Target', email: 'target@example.com', role: 'end-user' };
const existing = { id: 103, name: 'Existing', email: 'existing@example.com', role: 'end-user' };

function mockClient(options = {}) {
  const state = { ticketId: 1001, requester: original, emailCcs: [existing, target], draft: 'テスト下書き', attachments: ['dummy.txt'], public: false, assignee: 999, status: 'pending', tags: ['dummy'] };
  const calls = [];
  let hasFailed = false;
  return {
    state, calls,
    async get() { return { 'ticket.id': state.ticketId, 'ticket.requester': state.requester, 'ticket.emailCcs': structuredClone(state.emailCcs) }; },
    async request(options) { calls.push(['request', options]); return { user: target }; },
    async set(path, value) {
      calls.push(['set', path, value]);
      if (options.rejectSet) return { errors: { [path]: '権限なし' } };
      assert.equal(path, 'ticket.requester');
      state.requester = target;
      if (options.autoChangeCcs) state.emailCcs = [];
      return {};
    },
    async invoke(path, value) {
      calls.push(['invoke', path, value]);
      if (options.failAdd && path.endsWith('.add') && value.id === original.id && !hasFailed) {
        hasFailed = true;
        throw new Error('非公開の生レスポンス');
      }
      if (path.endsWith('.remove')) state.emailCcs = state.emailCcs.filter((user) => user.id !== value.id);
      else if (!options.ignoreAdd) state.emailCcs.push([original, existing, target].find((user) => user.id === value.id));
      return {};
    }
  };
}

test('候補は非公開投稿の有効なエンドユーザーのみ。最新日時とflag 2を集約', () => {
  const users = [original, target, { ...existing, role: 'agent' }, { ...existing, id: 104, email: '' }, { ...existing, id: 105, suspended: true }, { ...existing, id: 106, active: false }];
  const comments = [
    { author_id: original.id, public: true, created_at: '2026-01-01' },
    ...[102, 103, 104, 105, 106].map((id) => ({ author_id: id, public: false, created_at: '2026-01-01', metadata: { flags: [2] } })),
    { author_id: target.id, public: false, created_at: '2026-01-02' }
  ];
  const candidates = selectCandidates(comments, users);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].user.id, target.id);
  assert.equal(candidates[0].createdAt, '2026-01-02');
  assert.equal(candidates[0].hasConversationFlag, true);
});

test('To変更と元ToのCc追加だけを行い、新Toを含む既存Ccと下書き等を保持', async () => {
  const client = mockClient();
  const before = structuredClone(client.state);
  const plan = createPlan(await readState(client), target);
  const result = await applyPlan(client, plan);
  assert.equal(result.requester.id, target.id);
  assert.deepEqual(plan.emailCcs.map((user) => user.id), [103, 102, 101]);
  assert.equal(client.calls.filter(([, path]) => path === 'ticket.emailCcs.remove').length, 0);
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
  for (const field of ['draft', 'attachments', 'public', 'assignee', 'status', 'tags']) assert.deepEqual(client.state[field], before[field]);
  assert.ok(client.calls.filter(([kind]) => kind === 'request').every(([, options]) => options.type === 'GET'));
});

test('元Toが既にCcの場合、既存Ccを変更せず重複追加もしない', async () => {
  const client = mockClient();
  client.state.emailCcs.push(original);
  const beforeCcs = structuredClone(client.state.emailCcs);
  const result = await applyPlan(client, createPlan(await readState(client), target));
  assert.deepEqual(result.emailCcs, beforeCcs);
  assert.equal(client.calls.filter(([kind]) => kind === 'invoke').length, 0);
});

test('リクエスタ変更でCcが自動削除されても既存Ccを復元', async () => {
  const client = mockClient({ autoChangeCcs: true });
  const result = await applyPlan(client, createPlan(await readState(client), target));
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
});

test('同じ計画の再実行は変更とCc追加を重複しない', async () => {
  const client = mockClient();
  const plan = createPlan(await readState(client), target);
  await applyPlan(client, plan);
  const mutationCount = client.calls.filter(([kind]) => kind !== 'request').length;
  await applyPlan(client, plan);
  assert.equal(client.calls.filter(([kind]) => kind !== 'request').length, mutationCount);
});

test('途中失敗後、元Toを保持した計画で再試行', async () => {
  const client = mockClient({ failAdd: true });
  const plan = createPlan(await readState(client), target);
  await assert.rejects(applyPlan(client, plan));
  assert.equal(client.state.requester.id, target.id);
  const result = await applyPlan(client, plan);
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
});

test('適用前に追加されたCcも、自動削除と途中失敗を越えて保持', async () => {
  const client = mockClient({ autoChangeCcs: true, failAdd: true });
  client.state.emailCcs = [target];
  const plan = createPlan(await readState(client), target);
  client.state.emailCcs.push(existing);
  await assert.rejects(applyPlan(client, plan));
  const result = await applyPlan(client, plan);
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
});

test('権限拒否のerrorsを成功扱いせず、Cc操作を行わない', async () => {
  const client = mockClient({ rejectSet: true });
  await assert.rejects(applyPlan(client, createPlan(await readState(client), target)), /拒否/);
  assert.equal(client.calls.filter(([kind]) => kind === 'invoke').length, 0);
});

test('Cc追加が反映されない場合は最終状態確認に失敗', async () => {
  const client = mockClient({ ignoreAdd: true });
  await assert.rejects(applyPlan(client, createPlan(await readState(client), target)), /確認できません/);
});

test('別ユーザーへの手動変更を上書きしない', async () => {
  const client = mockClient();
  const plan = createPlan(await readState(client), target);
  client.state.requester = existing;
  await assert.rejects(applyPlan(client, plan), /別の宛先変更/);
  assert.equal(client.calls.filter(([kind]) => kind === 'set' || kind === 'invoke').length, 0);
});

test('同じToと元Toメールなしは計画作成時に拒否', async () => {
  const state = await readState(mockClient());
  assert.throws(() => createPlan(state, original), /現在のリクエスタ/);
  assert.throws(() => createPlan({ ...state, requester: { ...original, email: '' } }, target), /メールアドレス/);
});

test('Cc無効・ZAF取得エラーを拒否', async () => {
  assert.throws(() => checkedResult({ errors: { 'ticket.emailCcs': '無効' } }), /拒否/);
  await assert.rejects(readState({ get: async () => ({ 'ticket.id': 1001, 'ticket.requester': original, 'ticket.emailCcs': null }) }), /メールCc/);
});

test('コメントの全ページと投稿者を取得し、GETだけで候補抽出', async () => {
  const calls = [];
  const responses = [
    { comments: [{ author_id: 102, public: false, created_at: '2026-01-02', metadata: { flags: [2] } }], meta: { has_more: true, after_cursor: 'dummy+/=' } },
    { comments: [{ author_id: 101, public: false, created_at: '2026-01-01' }], meta: { has_more: false } },
    { users: [target, original] }
  ];
  const candidates = await loadCandidates({ request: async (options) => { calls.push(options); return responses.shift(); } }, 1001);
  assert.equal(candidates.length, 2);
  assert.ok(calls[1].url.includes('dummy%2B%2F%3D'));
  assert.ok(calls.every((options) => options.type === 'GET'));
});

test('ユーザー取得不完全の場合は候補を部分表示しない', async () => {
  const responses = [{ comments: [{ author_id: 102, public: false }], meta: { has_more: false } }, { users: [] }];
  await assert.rejects(loadCandidates({ request: async () => responses.shift() }, 1001), /投稿者情報/);
});

test('リクエスタとCcの反映が遅れても1回の適用で完了し、変更操作を重複しない', async () => {
  const client = mockClient();
  const plan = createPlan(await readState(client), target);
  const immediateSet = client.set;
  const immediateInvoke = client.invoke;
  client.set = async (...args) => { setTimeout(() => immediateSet(...args), 30); return {}; };
  client.invoke = async (...args) => { setTimeout(() => immediateInvoke(...args), 30); return {}; };
  const result = await applyPlan(client, plan);
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
  assert.equal(client.calls.filter(([kind]) => kind === 'set').length, 1);
  assert.equal(client.calls.filter(([kind, path]) => kind === 'invoke' && path.endsWith('.add')).length, 1);
});

test('初回のCc追加が反映されない場合、同じ元Toで自動再試行して完了', async () => {
  const client = mockClient();
  const plan = createPlan(await readState(client), target);
  const immediateInvoke = client.invoke;
  let originalAddCount = 0;
  client.invoke = async (path, value) => {
    if (path.endsWith('.add') && value.id === original.id && ++originalAddCount === 1) return {};
    return immediateInvoke(path, value);
  };
  const result = await applyPlan(client, plan);
  assert.equal(originalAddCount, 2);
  assert.equal(client.calls.filter(([kind]) => kind === 'set').length, 1);
  assert.deepEqual(result.emailCcs.map((user) => user.id).sort(), [101, 102, 103]);
});

test('反映待ちに別ユーザーへ変更された場合は自動再試行で上書きしない', async () => {
  const client = mockClient();
  const plan = createPlan(await readState(client), target);
  let setCount = 0;
  client.set = async () => { setCount += 1; setTimeout(() => { client.state.requester = existing; }, 30); return {}; };
  await assert.rejects(applyPlan(client, plan), /別の宛先変更/);
  assert.equal(setCount, 1);
  assert.equal(client.state.requester.id, existing.id);
});
