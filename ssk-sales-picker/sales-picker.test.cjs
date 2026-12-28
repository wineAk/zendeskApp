const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const appSource = readFileSync(join(__dirname, 'assets', 'main.js'), 'utf8');

function createAppContext() {
  const elements = new Map();
  const client = {
    metadata: async () => ({ version: '1.0.2', settings: {} }),
    get: async () => ({ colorScheme: 'light' }),
    on: () => undefined,
    invoke: async () => undefined,
    request: async () => undefined,
  };
  const document = {
    documentElement: { dataset: {} },
    body: {},
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, { addEventListener: () => undefined, dataset: {} });
      }
      return elements.get(id);
    },
  };
  const context = {
    document,
    window: {
      location: { search: '' },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
      ResizeObserver: null,
    },
    ZAFClient: { init: () => client },
    URLSearchParams,
    console: { log: () => undefined, warn: () => undefined, error: () => undefined },
  };

  runInNewContext(appSource, context);
  return context;
}

test('Sales検索payloadはmetaとsecure setting tokenを送る', () => {
  const context = createAppContext();
  const payloadJson = runInNewContext(
    `JSON.stringify(createSalesRequestOptions({ gasUrl: 'https://example.com/exec' }, 'C123456'))`,
    context,
  );
  const options = JSON.parse(payloadJson);
  const body = JSON.parse(options.data);

  assert.equal(options.secure, true);
  assert.deepEqual(body, {
    meta: { source: 'zendesk_app', type: 'sales', event: 'search' },
    secret: '{{setting.sharedSecret}}',
    registrationNumber: 'C123456',
  });
});

test('IME変換確定のEnterでは検索せず、通常のEnterだけで検索する', () => {
  const context = createAppContext();
  const prevented = runInNewContext(
    `[{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }, { isComposing: false, keyCode: 13 }]
      .map(init => {
        let prevented = false;
        elements.searchInput.value = '';
        handleSearchKeydown({ key: 'Enter', ...init, preventDefault: () => { prevented = true; } });
        return prevented;
      }).join()`,
    context,
  );

  assert.equal(prevented, 'false,false,true');
});

test('非JSONやHTML応答は本文を返さず、HTTP statusだけを表示する', () => {
  const context = createAppContext();
  assert.throws(
    () => runInNewContext(`parseJsonResponse('<html>private response</html>')`, context),
    /GASからJSON以外の応答が返されました/,
  );

  const message = runInNewContext(
    `getErrorMessage({ status: 404, responseText: '<html>private response</html>' })`,
    context,
  );
  assert.match(message, /HTTP 404/);
  assert.doesNotMatch(message, /private response|<html>/i);
});

test('JSON形式のGASエラーコードは画面表示に残す', () => {
  const context = createAppContext();
  const message = runInNewContext(`getErrorMessage(new Error('invalid_shared_secret'))`, context);

  assert.equal(message, 'invalid_shared_secret');
});

test('フィールド反映でerrorsが返った場合は失敗にする', async () => {
  const context = createAppContext();
  const run = errors => {
    context.setResult = { errors };
    return runInNewContext(
      `client.set = async () => setResult;
      setSalesCustomFields({ '会社名': 'テスト社' })`,
      context,
    );
  };

  await assert.doesNotReject(run({}));
  await assert.rejects(
    run({ 'ticket.customField:custom_field_1': { message: 'denied' } }),
    /反映できなかった項目があります.*custom_field_1/,
  );
});
