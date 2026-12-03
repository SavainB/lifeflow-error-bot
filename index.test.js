const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractErrorSignature,
  findDuplicateMessageIds,
  parseChannelIds,
  cleanChannel,
  cleanChannels,
  createBotServer,
} = require('./index');

function makeLifeFlowMsg(id, context, errorMsg, footer = 'LifeFlow ErrorTracking • ID: err_1') {
  return {
    id,
    timestamp: '2026-12-03T12:00:00.000Z',
    embeds: [
      {
        footer: { text: footer },
        fields: [
          { name: 'Contexte / Source', value: `\`${context}\`` },
          { name: "Message de l'erreur", value: errorMsg },
        ],
      },
    ],
  };
}

test('extractErrorSignature ignores human messages and non-LifeFlow embeds', () => {
  assert.equal(extractErrorSignature({ id: '1', content: 'hello', embeds: [] }), null);
  assert.equal(
    extractErrorSignature(makeLifeFlowMsg('2', 'Auth', 'Token expired', 'OtherBot • 123')),
    null
  );
});

test('extractErrorSignature extracts signature from LifeFlow embeds', () => {
  const sig = extractErrorSignature(makeLifeFlowMsg('10', 'Storage', '**Error**: Disk full'));
  assert.equal(sig, '`Storage`::**Error**: Disk full');
});

test('findDuplicateMessageIds keeps oldest message and marks newer duplicates', () => {
  const messages = [
    makeLifeFlowMsg('300', 'Sync', '**Error**: Timeout'),
    makeLifeFlowMsg('200', 'Auth', '**Error**: Invalid token'),
    makeLifeFlowMsg('100', 'Sync', '**Error**: Timeout'),
    { id: '250', content: 'Human comment', embeds: [] },
  ];

  const duplicates = findDuplicateMessageIds(messages);
  assert.deepEqual(duplicates, ['300']);
});

test('cleanChannel fetches messages and deletes only duplicates', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, method: options.method });
    if (options.method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          makeLifeFlowMsg('20', 'Nav', '**Error**: Route missing'),
          makeLifeFlowMsg('10', 'Nav', '**Error**: Route missing'),
        ],
      };
    }
    return { ok: true, status: 204 };
  };

  const stats = await cleanChannel({
    token: 'test-token',
    channelId: 'chan-1',
    fetchImpl: mockFetch,
    delayMs: 0,
  });

  assert.equal(stats.scanned, 2);
  assert.equal(stats.duplicatesFound, 1);
  assert.equal(stats.deleted, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'DELETE');
  assert.match(calls[1].url, /\/channels\/chan-1\/messages\/20$/);
});

test('createBotServer enforces cooldown lock on /wake', async () => {
  let fetchCount = 0;
  let now = 100_000;

  const mockFetch = async () => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      json: async () => [],
    };
  };

  const server = createBotServer({
    token: 'test-token',
    channelIds: 'chan-1,chan-2',
    cooldownMs: 10_000,
    delayMs: 0,
    fetchImpl: mockFetch,
    nowImpl: () => now,
  });

  let lastStatus = null;
  let lastBody = '';
  const invokeRoute = (url) => {
    lastStatus = null;
    lastBody = '';
    server.emit(
      'request',
      { url },
      {
        writeHead: (status) => {
          lastStatus = status;
        },
        end: (chunk) => {
          lastBody = String(chunk || '');
        },
      }
    );
    return { status: lastStatus, body: JSON.parse(lastBody) };
  };

  const res1 = invokeRoute('/wake');
  assert.equal(res1.status, 202);
  assert.equal(res1.body.status, 'cleaning_started');

  // Immediate second call should be skipped due to cooldown
  now += 2_000;
  const res2 = invokeRoute('/wake');
  assert.equal(res2.status, 202);
  assert.equal(res2.body.status, 'skipped_cooldown');

  // Wait a tick for async cleanup to finish
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 2);
});

test('parseChannelIds and cleanChannels process multiple comma-separated channels', async () => {
  assert.deepEqual(parseChannelIds(' 111 , 222 ,, '), ['111', '222']);

  const visitedUrls = [];
  const mockFetch = async (url) => {
    visitedUrls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => [],
    };
  };

  const stats = await cleanChannels({
    token: 'test-token',
    channelIds: '111,222',
    fetchImpl: mockFetch,
    delayMs: 0,
  });

  assert.equal(stats.channels, 2);
  assert.equal(visitedUrls.length, 2);
  assert.match(visitedUrls[0], /\/channels\/111\/messages/);
  assert.match(visitedUrls[1], /\/channels\/222\/messages/);
});
