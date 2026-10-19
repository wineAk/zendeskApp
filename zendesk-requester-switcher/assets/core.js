export class AppError extends Error {}
class StateNotReadyError extends AppError {}

const STATE_POLL_INTERVAL_MS = 100;
const STATE_POLL_ATTEMPTS = 20;

export function checkedResult(result) {
  if (result?.errors && Object.keys(result.errors).length) throw new AppError('ZAF操作が拒否されました。権限とCc設定を確認してください。');
  return result;
}

export function isEligibleUser(user) {
  return Number.isSafeInteger(user?.id) && user.id > 0 && user.role === 'end-user' &&
    typeof user.email === 'string' && user.email.trim().length > 0 && !user.suspended && !user.deleted && user.active !== false;
}

export function selectCandidates(comments, users) {
  const usersById = new Map(users.map((user) => [user.id, user]));
  const candidatesById = new Map();
  for (const comment of comments) {
    const user = usersById.get(comment.author_id);
    if (comment.public !== false || !isEligibleUser(user)) continue;
    const previous = candidatesById.get(user.id);
    const hasConversationFlag = Array.isArray(comment.metadata?.flags) && comment.metadata.flags.includes(2);
    const isLatest = !previous || comment.created_at > previous.createdAt;
    candidatesById.set(user.id, {
      user,
      createdAt: isLatest ? comment.created_at : previous.createdAt,
      hasConversationFlag: hasConversationFlag || previous?.hasConversationFlag || false
    });
  }
  return [...candidatesById.values()].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

export async function readState(client) {
  const result = checkedResult(await client.get(['ticket.id', 'ticket.requester', 'ticket.emailCcs']));
  const ticketId = result['ticket.id'];
  const requester = result['ticket.requester'];
  const emailCcs = result['ticket.emailCcs'];
  if (!Number.isSafeInteger(ticketId) || ticketId <= 0) throw new AppError('保存済みチケットで使用してください。');
  if (!Number.isSafeInteger(requester?.id) || requester.id <= 0) throw new AppError('現在のリクエスタを取得できません。');
  if (!Array.isArray(emailCcs) || emailCcs.some((user) => !Number.isSafeInteger(user.id))) throw new AppError('メールCcを取得できません。Ccの有効化と権限を確認してください。');
  return { ticketId, requester, emailCcs };
}

export function stateKey(state) {
  return JSON.stringify([state.ticketId, state.requester.id, state.emailCcs.map((user) => user.id).sort((left, right) => left - right)]);
}

export function expectedCcs(state) {
  const usersById = new Map([...state.emailCcs, state.requester].map((user) => [user.id, user]));
  return [...usersById.values()];
}

export async function requestJson(client, url) {
  return client.request({ url, type: 'GET', dataType: 'json', cache: false, timeout: 15000 });
}

export async function loadCandidates(client, ticketId) {
  const comments = [];
  let cursor = null;
  const cursors = new Set();
  // 本文・添付・IP等は保持せず、候補抽出に必要な情報だけを残す。
  for (let page = 0; page < 100; page += 1) {
    const url = `/api/v2/tickets/${ticketId}/comments.json?page[size]=100&sort=-created_at${cursor ? `&page[after]=${encodeURIComponent(cursor)}` : ''}`;
    const result = await requestJson(client, url);
    if (!Array.isArray(result.comments)) throw new AppError('コメントを取得できません。');
    for (const comment of result.comments) {
      if (comment.public === false) comments.push({ author_id: comment.author_id, public: false, created_at: comment.created_at, metadata: { flags: comment.metadata?.flags } });
    }
    if (result.meta?.has_more !== true) break;
    cursor = result.meta.after_cursor;
    if (!cursor || cursors.has(cursor) || page === 99) throw new AppError('コメントを最後まで取得できません。再取得してください。');
    cursors.add(cursor);
  }
  const authorIds = [...new Set(comments.map((comment) => comment.author_id))];
  const users = [];
  if (authorIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new AppError('投稿者IDを取得できません。');
  for (let offset = 0; offset < authorIds.length; offset += 100) {
    const ids = authorIds.slice(offset, offset + 100);
    const result = await requestJson(client, `/api/v2/users/show_many.json?ids=${ids.join(',')}&include_deleted=true`);
    if (!Array.isArray(result.users) || ids.some((id) => !result.users.some((user) => user.id === id))) throw new AppError('一部の投稿者情報を取得できません。');
    users.push(...result.users);
  }
  return selectCandidates(comments, users);
}

export function createPlan(state, target) {
  if (state.requester.id === target.id) throw new AppError('選択した人は現在のリクエスタです。');
  if (!isEligibleUser(target)) throw new AppError('変更先のユーザーを確認できません。');
  if (!state.requester.email?.trim()) throw new AppError('現在のリクエスタにメールアドレスがないためCcへ移動できません。');
  return { ticketId: state.ticketId, original: state.requester, target, emailCcs: expectedCcs(state) };
}

async function applyPlanOnce(client, plan) {
  const getCompatibleState = async () => {
    const state = await readState(client);
    if (state.ticketId !== plan.ticketId || ![plan.original.id, plan.target.id].includes(state.requester.id) ||
        (plan.hasRequesterApplied && state.requester.id !== plan.target.id)) {
      throw new AppError('別の宛先変更を検出しました。現在の宛先を確認して手動で復旧してください。');
    }
    return state;
  };
  const waitForState = async (matches, message, requiredStableReads = 1) => {
    let stableReads = 0;
    let previousStateKey = null;
    for (let attempt = 0; attempt < STATE_POLL_ATTEMPTS; attempt += 1) {
      const actualState = await getCompatibleState();
      const actualStateKey = stateKey(actualState);
      stableReads = matches(actualState) ? (actualStateKey === previousStateKey ? stableReads + 1 : 1) : 0;
      previousStateKey = actualStateKey;
      if (stableReads >= requiredStableReads) return actualState;
      if (attempt < STATE_POLL_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, STATE_POLL_INTERVAL_MS));
    }
    throw new StateNotReadyError(message);
  };
  const targetResult = await requestJson(client, `/api/v2/users/${plan.target.id}.json`);
  if (targetResult.user?.id !== plan.target.id || !isEligibleUser(targetResult.user)) throw new AppError('変更先のユーザーが利用できません。');
  let state = await getCompatibleState();
  // 変更直前のCcも保持し、変更に伴うZendeskの自動削除を補う。
  const requiredCcs = new Map([...plan.emailCcs, ...state.emailCcs, plan.original].map((user) => [user.id, user]));
  plan.emailCcs = [...requiredCcs.values()];
  if (state.requester.id !== plan.target.id) checkedResult(await client.set('ticket.requester', { id: plan.target.id }));
  // API完了後もZendeskの編集状態が反映途中の場合があるため、再取得して待つ。
  state = await waitForState((actualState) => actualState.requester.id === plan.target.id, 'リクエスタ変更を確認できません。変更権限を確認してください。');
  plan.hasRequesterApplied = true;
  for (const user of requiredCcs.values()) {
    state = await getCompatibleState();
    if (state.requester.id !== plan.target.id) throw new AppError('適用中にリクエスタが変わりました。宛先を確認してください。');
    if (!state.emailCcs.some((emailCc) => emailCc.id === user.id)) {
      checkedResult(await client.invoke('ticket.emailCcs.add', { id: user.id }));
      await waitForState((actualState) => actualState.emailCcs.some((emailCc) => emailCc.id === user.id), 'Ccの追加を確認できません。Cc設定・追加上限・権限を確認してください。');
    }
  }
  return waitForState((actualState) => actualState.requester.id === plan.target.id &&
    [...requiredCcs.keys()].every((id) => actualState.emailCcs.some((user) => user.id === id)),
  '変更後のTo/Ccを確認できません。Cc設定・追加上限・権限を確認してください。', 3);
}

export async function applyPlan(client, plan) {
  try {
    return await applyPlanOnce(client, plan);
  } catch (error) {
    // 反映待ちの不一致だけを同じ計画で1回再試行する。権限・通信エラーは再試行しない。
    if (!(error instanceof StateNotReadyError)) throw error;
    return applyPlanOnce(client, plan);
  }
}
