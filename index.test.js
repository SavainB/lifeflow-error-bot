const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseVersion,
  extractErrorSignature,
  findDeletableMessages,
  findDuplicateMessageIds,
  cleanChannel,
  upsertReportMessages,
  createBotServer,
} = require('./index');

function makeLifeFlowMsg(
  id,
  context,
  errorMsg,
  { version = '1.3.7', footer = 'LifeFlow ErrorTracking • ID: err_1' } = {}
) {
  return {
    id,
    timestamp: '2026-12-03T12:00:00.000Z',
    embeds: [
      {
        footer: { text: footer },
        fields: [
          { name: 'Contexte / Source', value: `\`${context}\`` },
          { name: "Version de l'app", value: `\`v${version}\`` },
          { name: "Message de l'erreur", value: errorMsg },
        ],
      },
    ],
  };
}

test('extractErrorSignature ignores human messages, report embeds and non-LifeFlow embeds', () => {
  assert.equal(extractErrorSignature({ id: '1', content: 'hello', embeds: [] }), null);
  assert.equal(
    extractErrorSignature(makeLifeFlowMsg('2', 'Auth', 'Token expired', { footer: 'OtherBot • 123' })),
    null
  );
  assert.equal(
    extractErrorSignature(
      makeLifeFlowMsg('3', 'Auth', 'Token expired', {
        footer: 'LifeFlow ErrorBot • Rapport (2/10)',
      })
    ),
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

test('findDeletableMessages enforces N - 2 version rule (1.3.7 and 1.4.0)', () => {
  assert.equal(parseVersion('`v1.3.7`').label, '1.3.7');

  const msgs137 = [
    makeLifeFlowMsg('1', 'A', 'Err 1', { version: '1.3.4' }),
    makeLifeFlowMsg('2', 'B', 'Err 2', { version: '1.3.5' }),
    makeLifeFlowMsg('3', 'C', 'Err 3', { version: '1.3.6' }),
    makeLifeFlowMsg('4', 'D', 'Err 4', { version: '1.3.7' }),
    { id: '5', content: 'Message humain', embeds: [] },
  ];
  const res137 = findDeletableMessages(msgs137, { currentVersion: '1.3.7' });
  assert.deepEqual(res137.outdatedIds, ['1', '2']);
  assert.deepEqual(res137.duplicateIds, []);

  const msgs140 = [
    makeLifeFlowMsg('10', 'A', 'Err A', { version: '1.3.7' }),
    makeLifeFlowMsg('11', 'B', 'Err B', { version: '1.3.8' }),
    makeLifeFlowMsg('12', 'C', 'Err C', { version: '1.3.9' }),
    makeLifeFlowMsg('13', 'D', 'Err D', { version: '1.4.0' }),
  ];
  const res140 = findDeletableMessages(msgs140);
  assert.deepEqual(res140.outdatedIds, ['10', '11']);
});

test('upsertReportMessages patches incomplete report up to 10 items and posts overflow', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return { ok: true, status: 200 };
  };

  const existingReport = {
    id: '999',
    timestamp: '2026-12-20T10:00:00.000Z',
    embeds: [
      {
        description: Array.from({ length: 8 }, (_, i) => `${i + 1}. [doublon | v1.3.7 | Auth] Err ${i + 1}`).join('\n'),
        footer: { text: 'LifeFlow ErrorBot • Rapport (8/10)' },
      },
    ],
  };

  const deletedItems = [
    { id: '1', reason: 'doublon', version: '1.3.7', context: 'Sync', errorMessage: 'Timeout A' },
    { id: '2', reason: 'doublon', version: '1.3.7', context: 'Sync', errorMessage: 'Timeout B' },
    { id: '3', reason: 'version <= N-2', version: '1.3.5', context: 'Nav', errorMessage: 'Old err' },
  ];

  const updates = await upsertReportMessages({
    token: 'test-token',
    reportChannelId: 'chan-1',
    existingMessages: [existingReport],
    deletedItems,
    fetchImpl: mockFetch,
  });

  assert.equal(updates, 2);
  assert.equal(calls[0].method, 'PATCH');
  assert.match(calls[0].url, /\/messages\/999$/);
  assert.equal(calls[0].body.embeds[0].footer.text, 'LifeFlow ErrorBot • Rapport (10/10)');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body.embeds[0].footer.text, 'LifeFlow ErrorBot • Rapport (1/10)');
});

test('cleanChannel deletes duplicates and outdated versions and posts report', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, method: options.method });
    if (options.method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => [
          makeLifeFlowMsg('30', 'Nav', '**Error**: Route missing', { version: '1.3.7' }),
          makeLifeFlowMsg('20', 'Nav', '**Error**: Route missing', { version: '1.3.7' }),
          makeLifeFlowMsg('10', 'Old', '**Error**: Legacy crash', { version: '1.3.5' }),
        ],
      };
    }
    return { ok: true, status: 204 };
  };

  const stats = await cleanChannel({
    token: 'test-token',
    channelId: 'chan-1',
    currentVersion: '1.3.7',
    fetchImpl: mockFetch,
    delayMs: 0,
  });

  assert.equal(stats.scanned, 3);
  assert.equal(stats.outdatedFound, 1);
  assert.equal(stats.duplicatesFound, 1);
  assert.equal(stats.deleted, 2);
  assert.equal(stats.reportUpdates, 1);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 2);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
});

test('createBotServer enforces cooldown lock on /wake and exposes diagnostics on /health', async () => {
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
    currentVersion: '1.3.7',
    cooldownMs: 10_000,
    delayMs: 0,
    fetchImpl: mockFetch,
    nowImpl: () => now,
  });

  const invokeRoute = (url) => {
    let status = null;
    let body = '';
    server.emit(
      'request',
      { url },
      {
        writeHead: (s) => {
          status = s;
        },
        end: (chunk) => {
          body = String(chunk || '');
        },
      }
    );
    return { status, body: JSON.parse(body) };
  };

  const res1 = invokeRoute('/wake');
  assert.equal(res1.status, 202);
  assert.equal(res1.body.status, 'cleaning_started');

  now += 2_000;
  const res2 = invokeRoute('/wake');
  assert.equal(res2.status, 202);
  assert.equal(res2.body.status, 'skipped_cooldown');

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 2);

  const health = invokeRoute('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.config.hasToken, true);
  assert.equal(health.body.config.channelsCount, 2);
  assert.equal(health.body.lastRun.status, 'ok');
});
