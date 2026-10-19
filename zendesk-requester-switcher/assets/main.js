import { AppError, applyPlan, createPlan, expectedCcs, loadCandidates, readState, stateKey } from './core.js';

const elements = Object.fromEntries(['refresh', 'current', 'candidates', 'preview', 'apply', 'repair', 'status', 'app-version'].map((id) => [id, document.getElementById(id)]));
const client = globalThis.ZAFClient?.init();
let currentState = null;
let candidates = [];
let selectedUser = null;
let pendingPlan = null;
let isBusy = false;
let isSwitching = false;
let isStale = false;

function formatUser(user) {
  return `${user.name || '名前なし'} <${user.email || 'メールなし'}>`;
}

function formatState(state) {
  return `To: ${formatUser(state.requester)}\nCc: ${state.emailCcs.length ? state.emailCcs.map(formatUser).join('\n    ') : 'なし'}`;
}

function setColorScheme(colorScheme) {
  const normalizedColorScheme = String(colorScheme || '').toLowerCase();
  if (['light', 'dark'].includes(normalizedColorScheme)) document.documentElement.dataset.colorScheme = normalizedColorScheme;
}

async function initAppearance() {
  setColorScheme(new URLSearchParams(globalThis.location?.search || '').get('colorScheme'));
  client.on('colorScheme.changed', setColorScheme);
  await Promise.allSettled([
    client.get('colorScheme').then((result) => setColorScheme(result.colorScheme)),
    client.metadata().then((metadata) => {
      if (metadata.version) elements['app-version'].textContent = `v${metadata.version}`;
    })
  ]);
}

function renderAddressTable(container, state) {
  container.replaceChildren();
  const table = document.createElement('table');
  table.className = 'preview-table';
  const rows = [['To', state ? [state.requester] : []], ['Cc', state?.emailCcs || []]];
  for (const [label, users] of rows) {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = label;
    const cell = document.createElement('td');
    const list = document.createElement('div');
    list.className = 'address-list';
    if (!users.length) list.textContent = state ? 'なし' : '—';
    for (const user of users) {
      const text = document.createElement('div');
      text.className = 'address-user';
      text.textContent = formatUser(user);
      text.title = text.textContent;
      list.append(text);
    }
    cell.append(list);
    row.append(heading, cell);
    table.append(row);
  }
  container.append(table);
}

function formatDate(createdAt) {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '日時不明';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function setStatus(message, kind = 'info') {
  elements.status.textContent = message;
  elements.status.dataset.kind = kind;
}

function updateControls() {
  elements.refresh.disabled = isBusy;
  elements.apply.disabled = isBusy || isStale || Boolean(pendingPlan) || !selectedUser || !currentState || selectedUser.id === currentState.requester.id;
  elements.repair.hidden = !pendingPlan;
  elements.repair.disabled = isBusy;
  for (const input of elements.candidates.querySelectorAll('input')) input.disabled = isBusy || Boolean(pendingPlan);
}

function renderPreview() {
  renderAddressTable(elements.preview, selectedUser && currentState
    ? { requester: selectedUser, emailCcs: expectedCcs(currentState) }
    : null);
  updateControls();
}

function renderCandidates() {
  elements.candidates.replaceChildren();
  if (!candidates.length) elements.candidates.textContent = '変更先の候補はありません。';
  for (const candidate of candidates) {
    const label = document.createElement('label');
    label.className = 'candidate';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'requester';
    input.value = String(candidate.user.id);
    input.checked = selectedUser?.id === candidate.user.id;
    input.addEventListener('change', () => {
      selectedUser = candidate.user;
      renderPreview();
    });
    const text = document.createElement('span');
    text.className = 'candidate__content';
    const userText = document.createElement('span');
    userText.className = 'candidate__user';
    userText.textContent = formatUser(candidate.user);
    const details = document.createElement('span');
    details.className = 'candidate__details';
    const dateText = document.createElement('span');
    dateText.textContent = `(${formatDate(candidate.createdAt)})`;
    details.append(dateText);
    label.title = `${formatUser(candidate.user)}\n最終の非公開投稿: ${formatDate(candidate.createdAt)}`;
    if (candidate.hasConversationFlag) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '未参加';
      badge.title = '会話の参加者ではなかった投稿あり (flags: 2)';
      details.append(badge);
    }
    text.append(userText, details);
    label.append(input, text);
    elements.candidates.append(label);
  }
  updateControls();
}

function failureMessage() {
  return '処理が完了していません。保存・送信する前に、現在の宛先とCc設定・変更権限を確認してください。';
}

async function refresh() {
  if (isBusy) return;
  isBusy = true;
  selectedUser = null;
  currentState = null;
  candidates = [];
  renderAddressTable(elements.current, null);
  updateControls();
  renderCandidates();
  renderPreview();
  setStatus('宛先と候補を取得しています…');
  try {
    currentState = await readState(client);
    renderAddressTable(elements.current, currentState);
    candidates = await loadCandidates(client, currentState.ticketId);
    // 候補の取得中に編集された宛先も読み直す。
    const latestState = await readState(client);
    if (latestState.ticketId !== currentState.ticketId) throw new Error('チケットが変わりました。再取得してください。');
    currentState = latestState;
    isStale = false;
    renderAddressTable(elements.current, currentState);
    renderCandidates();
    setStatus(pendingPlan ? `${failureMessage()}\n再試行するか、手動でToを ${formatUser(pendingPlan.target)}、Ccへ ${formatUser(pendingPlan.original)} を追加し、他のCcを保持してください。` : '', pendingPlan ? 'error' : 'info');
  } catch {
    // APIのエラー本文には顧客情報が含まれ得るため、表示・ログに出さない。
    currentState = null;
    setStatus('宛先または投稿者情報を取得できません。メールCcの有効化、アクセス権限、接続を確認して再取得してください。', 'error');
  } finally {
    isBusy = false;
    renderPreview();
  }
}

async function runSwitch(isRepair = false) {
  if (isBusy || (!isRepair && (pendingPlan || isStale || !selectedUser || !currentState))) return;
  isBusy = true;
  isSwitching = true;
  updateControls();
  setStatus('宛先を変更しています。反映が完了するまでお待ちください…');
  try {
    if (!isRepair) {
      const latestState = await readState(client);
      if (stateKey(latestState) !== stateKey(currentState)) {
        currentState = latestState;
        renderAddressTable(elements.current, currentState);
        isStale = false;
        setStatus('現在の宛先が変わりました。更新した変更後の宛先を確認して、もう一度ボタンを押してください。');
        return;
      }
      pendingPlan = createPlan(latestState, selectedUser);
    }
    if (!pendingPlan) return;
    currentState = await applyPlan(client, pendingPlan);
    renderAddressTable(elements.current, currentState);
    pendingPlan = null;
    selectedUser = null;
    isStale = false;
    renderCandidates();
    setStatus('宛先を変更しました。保存・送信は通常の操作で行ってください', 'success');
  } catch (error) {
    let actualState = '現在の宛先を再取得できません。Zendeskの返信欄で確認してください。';
    try {
      currentState = await readState(client);
      actualState = formatState(currentState);
      renderAddressTable(elements.current, currentState);
    } catch {
      currentState = null;
      elements.current.textContent = actualState;
    }
    // 自前のメッセージだけ表示し、ZAF・RESTの生レスポンスは表示しない。
    const reason = error instanceof AppError ? error.message : 'Zendeskが操作を受け付けませんでした。';
    const recovery = pendingPlan ? `\n「途中の宛先変更を再試行」で続行できます。手動の場合はToを ${formatUser(pendingPlan.target)}、Ccへ ${formatUser(pendingPlan.original)} を追加し、既存のCcを保持してください。` : '';
    setStatus(`${failureMessage()}\n${reason}\n現在の状態:\n${actualState}${recovery}`, 'error');
  } finally {
    isBusy = false;
    isSwitching = false;
    renderPreview();
  }
}

function markStale() {
  if (isBusy) return;
  isStale = true;
  updateControls();
  setStatus(pendingPlan ? failureMessage() : '宛先が変更されました。「再取得」で最新の状態を確認してください。', pendingPlan ? 'error' : 'info');
}

if (client) {
  initAppearance();
  elements.refresh.addEventListener('click', refresh);
  elements.apply.addEventListener('click', () => runSwitch());
  elements.repair.addEventListener('click', () => runSwitch(true));
  client.on('ticket.requester.id.changed', markStale);
  client.on('ticket.emailCcs.changed', markStale);
  client.on('ticket.updated', markStale);
  // 宛先の変更途中に通常の保存が重ならないようにする。
  client.on('ticket.save', () => isSwitching || pendingPlan ? '宛先の変更が完了していません。アプリの現在の状態を確認してください。' : true);
  new ResizeObserver(() => {
    client.invoke('resize', { width: '100%', height: Math.min(1800, document.body.scrollHeight + 16) }).catch(() => {});
  }).observe(document.body);
  refresh();
} else {
  elements.refresh.disabled = true;
  setStatus('Zendeskのチケットサイドバーで開いてください。', 'error');
}
