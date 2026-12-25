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
const {
  parseDashboardMessage,
  pickDefaultChannelId,
  computeChannelStats,
  buildFeedbackEmbed,
} = require('./dashboardService');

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

test('parseDashboardMessage parses feedback embeds and preserves Discord IDs', () => {
  const feedbackMsg = {
    id: 'msg-fb-1',
    timestamp: '2026-12-25T10:00:00.000Z',
    embeds: [
      {
        title: '💡 Suggestion de Fonctionnalité (Idea)',
        color: 0x3498db,
        footer: { text: 'LifeFlow Feedback System' },
        fields: [
          { name: 'Évaluation', value: '⭐⭐⭐⭐☆ (4/5)' },
          { name: 'Plateforme / Système', value: 'ios (v18.1)' },
          { name: "Version de l'app", value: '1.3.7' },
          { name: 'ID Appareil (copier pour répondre)', value: '`dev-99`' },
          { name: 'Commentaire / Description', value: 'Ajouter un mode sombre AMOLED' },
        ],
      },
    ],
  };

  const parsed = parseDashboardMessage(feedbackMsg, 'chan-feedback');
  assert.equal(parsed.messageId, 'msg-fb-1');
  assert.equal(parsed.channelId, 'chan-feedback');
  assert.equal(parsed.kind, 'feedback');
  assert.equal(parsed.feedbackType, 'feature');
  assert.equal(parsed.rating, 4);
  assert.equal(parsed.appVersion, '1.3.7');
  assert.equal(parsed.installationId, 'dev-99');
  assert.equal(parsed.summary, 'Ajouter un mode sombre AMOLED');
});

test('pickDefaultChannelId selects feedback channel by explicit ID or name', () => {
  const channels = [
    { id: 'c1', name: '#erreurs-app' },
    { id: 'c2', name: '#avis-utilisateurs' },
  ];
  assert.equal(pickDefaultChannelId(channels), 'c2');
  assert.equal(pickDefaultChannelId(channels, 'c1'), 'c1');
});

test('dashboard auth, default feedback channel, manual refresh and confirmed delete', async () => {
  let deleteShouldFail = false;
  let messagesInFeedback = [
    {
      id: 'fb-1',
      timestamp: '2026-12-25T11:00:00.000Z',
      embeds: [
        {
          title: '💬 Avis Général',
          footer: { text: 'LifeFlow Feedback System' },
          fields: [{ name: 'Commentaire / Description', value: 'Super app !' }],
        },
      ],
    },
  ];

  const mockFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (url.endsWith('/channels/chan-err')) {
      return { ok: true, status: 200, json: async () => ({ id: 'chan-err', name: 'erreurs' }) };
    }
    if (url.endsWith('/channels/chan-fb')) {
      return { ok: true, status: 200, json: async () => ({ id: 'chan-fb', name: 'avis-users' }) };
    }
    if (method === 'GET' && url.includes('/channels/chan-fb/messages')) {
      return { ok: true, status: 200, json: async () => messagesInFeedback };
    }
    if (method === 'DELETE' && url.includes('/channels/chan-fb/messages/fb-1')) {
      if (deleteShouldFail) {
        return { ok: false, status: 403 };
      }
      messagesInFeedback = messagesInFeedback.filter((m) => m.id !== 'fb-1');
      return { ok: true, status: 204 };
    }
    return { ok: true, status: 200, json: async () => [] };
  };

  const { Readable } = require('node:stream');
  const server = createBotServer({
    token: 'bot-token',
    channelIds: 'chan-err,chan-fb',
    dashboardPassword: 'secret-password-123',
    sessionSecret: 'test-session-secret',
    fetchImpl: mockFetch,
  });

  const request = (method, url, { headers = {}, body = null } = {}) =>
    new Promise((resolve) => {
      const req = new Readable({
        read() {
          if (body !== null) {
            this.push(typeof body === 'string' ? body : JSON.stringify(body));
          }
          this.push(null);
        },
      });
      req.method = method;
      req.url = url;
      req.headers = headers;

      let status = null;
      let resHeaders = {};
      let rawBody = '';
      const res = {
        writeHead(s, h = {}) {
          status = s;
          resHeaders = h;
        },
        end(chunk) {
          rawBody += String(chunk || '');
          resolve({
            status,
            headers: resHeaders,
            json: () => JSON.parse(rawBody || '{}'),
          });
        },
      };
      server.emit('request', req, res);
    });

  // 1. Non authentifié -> 401
  const unauth = await request('GET', '/api/messages');
  assert.equal(unauth.status, 401);

  // 2. Mauvais mot de passe -> 401
  const badLogin = await request('POST', '/api/login', {
    headers: { 'Content-Type': 'application/json' },
    body: { password: 'wrong' },
  });
  assert.equal(badLogin.status, 401);

  // 3. Bon mot de passe -> 200 + cookie HttpOnly
  const goodLogin = await request('POST', '/api/login', {
    headers: { 'Content-Type': 'application/json' },
    body: { password: 'secret-password-123' },
  });
  assert.equal(goodLogin.status, 200);
  const cookieHeader = goodLogin.headers['Set-Cookie'].split(';')[0];

  // 4. GET /api/messages sans channelId charge le salon avis par défaut
  const msgRes = await request('GET', '/api/messages', {
    headers: { cookie: cookieHeader },
  });
  assert.equal(msgRes.status, 200);
  const msgData = msgRes.json();
  assert.equal(msgData.channelId, 'chan-fb');
  assert.equal(msgData.messages.length, 1);
  assert.equal(msgData.messages[0].messageId, 'fb-1');

  // 5. Échec Discord lors de la suppression -> message conservé en RAM
  deleteShouldFail = true;
  const failDel = await request('DELETE', '/api/messages/chan-fb/fb-1', {
    headers: { cookie: cookieHeader },
  });
  assert.equal(failDel.status, 403);

  const stillCached = (
    await request('GET', '/api/messages?channelId=chan-fb', {
      headers: { cookie: cookieHeader },
    })
  ).json();
  assert.equal(stillCached.messages.length, 1);

  // 6. Suppression confirmée par Discord -> retiré de la RAM
  deleteShouldFail = false;
  const okDel = await request('DELETE', '/api/messages/chan-fb/fb-1', {
    headers: { cookie: cookieHeader },
  });
  assert.equal(okDel.status, 200);

  const afterDel = (
    await request('GET', '/api/messages?channelId=chan-fb', {
      headers: { cookie: cookieHeader },
    })
  ).json();
  assert.equal(afterDel.messages.length, 0);

  // 7. Rafraîchissement manuel récupère les nouveaux messages Discord
  messagesInFeedback.push({
    id: 'fb-2',
    timestamp: '2026-12-25T12:00:00.000Z',
    embeds: [
      {
        title: '🔴 Signalement de Bug',
        footer: { text: 'LifeFlow Feedback System' },
        fields: [{ name: 'Commentaire / Description', value: 'Nouveau retour' }],
      },
    ],
  });
  const refreshRes = await request('POST', '/api/refresh', {
    headers: { cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: { channelId: 'chan-fb' },
  });
  assert.equal(refreshRes.status, 200);
  const refreshed = refreshRes.json();
  assert.equal(refreshed.fromCache, false);
  assert.equal(refreshed.messages.length, 1);
  assert.equal(refreshed.messages[0].messageId, 'fb-2');
});

test('computeChannelStats counts unique users for errors/warnings and all messages', () => {
  const parsed = [
    {
      messageId: '1',
      channelId: 'c1',
      kind: 'error',
      severity: 'error',
      installationId: 'user-A',
      appVersion: '1.4.0',
    },
    {
      messageId: '2',
      channelId: 'c1',
      kind: 'error',
      severity: 'warn',
      installationId: 'user-A',
      appVersion: '1.4.0',
    },
    {
      messageId: '3',
      channelId: 'c1',
      kind: 'error',
      severity: 'error',
      installationId: 'user-B',
      appVersion: '1.3.9',
    },
    {
      messageId: '4',
      channelId: 'c1',
      kind: 'feedback',
      severity: 'info',
      installationId: 'user-C',
      appVersion: '1.4.0',
    },
    {
      messageId: '5',
      channelId: 'c1',
      kind: 'report',
      title: '🧹 Rapport (1/10)',
      summary: '1. [doublon | v1.3.8 | Sync] Timeout',
      timestamp: '2026-12-25T10:00:00.000Z',
    },
  ];

  const stats = computeChannelStats(parsed);
  assert.equal(stats.errorUniqueUsersCount, 2);
  assert.equal(stats.allUniqueUsersCount, 3);
  assert.equal(stats.errorUsers[0].id, 'user-A');
  assert.equal(stats.errorUsers[0].count, 2);
  assert.equal(stats.versions[0].version, '1.4.0');
  assert.equal(stats.versions[0].count, 3);
  assert.equal(stats.latestReport.messageId, '5');
});

test('buildFeedbackEmbed matches LifeFlow Feedback System format', () => {
  const embed = buildFeedbackEmbed({
    type: 'feature',
    rating: 5,
    platform: 'ios (v18)',
    appVersion: '1.4.0',
    installationId: 'inst-99',
    comment: 'Super idée',
  });
  assert.equal(embed.title, '💡 Suggestion de Fonctionnalité (Idea)');
  assert.equal(embed.color, 0x3498db);
  assert.equal(embed.footer.text, 'LifeFlow Feedback System');
  assert.ok(embed.fields.some((f) => f.name === 'Évaluation' && f.value.includes('(5/5)')));
  assert.ok(embed.fields.some((f) => f.name === 'ID Appareil (copier pour répondre)' && f.value === '`inst-99`'));
});

test('dashboard API supports clean preview, selective clean, delete-by-version, create and edit note', async (t) => {
  const messagesInErr = [
    makeLifeFlowMsg('e1', 'Auth', 'Token expired', { version: '1.3.9' }),
    makeLifeFlowMsg('e2', 'Auth', 'Token expired', { version: '1.3.9' }),
    makeLifeFlowMsg('e3', 'Sync', 'Timeout', { version: '1.3.8' }),
  ];
  const deletedCalls = [];
  let createdSeq = 1;

  const mockFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (url.endsWith('/channels/chan-err') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ id: 'chan-err', name: 'erreurs' }) };
    }
    if (url.includes('/channels/chan-err/messages?') && method === 'GET') {
      return { ok: true, status: 200, json: async () => [...messagesInErr] };
    }
    if (url.endsWith('/channels/chan-err/messages') && method === 'POST') {
      const body = JSON.parse(options.body);
      const newMsg = {
        id: `new-${createdSeq++}`,
        timestamp: '2026-12-25T16:00:00.000Z',
        ...body,
      };
      messagesInErr.unshift(newMsg);
      return { ok: true, status: 201, json: async () => newMsg };
    }
    if (url.includes('/channels/chan-err/messages/') && method === 'DELETE') {
      const id = url.split('/').pop();
      deletedCalls.push(id);
      const idx = messagesInErr.findIndex((m) => m.id === id);
      if (idx !== -1) messagesInErr.splice(idx, 1);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const server = createBotServer({
    token: 'bot-token',
    channelIds: 'chan-err',
    dashboardPassword: 'secret',
    sessionSecret: 'secret-key',
    delayMs: 0,
    fetchImpl: mockFetch,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const request = async (method, path, { headers = {}, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: () => JSON.parse(text) };
  };

  const loginRes = await request('POST', '/api/login', {
    headers: { 'Content-Type': 'application/json' },
    body: { password: 'secret' },
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // 1. Clean preview returns duplicate e2 without deleting
  const previewRes = await request('POST', '/api/clean/preview', {
    headers: { cookie, 'Content-Type': 'application/json' },
    body: { channelId: 'chan-err' },
  });
  assert.equal(previewRes.status, 200);
  assert.deepEqual(previewRes.json().items.map((i) => i.id), ['e2']);
  assert.equal(deletedCalls.length, 0);

  // 2. Selective clean deletes only selected e2
  const cleanRes = await request('POST', '/api/clean', {
    headers: { cookie, 'Content-Type': 'application/json' },
    body: { channelId: 'chan-err', messageIds: ['e2'] },
  });
  assert.equal(cleanRes.status, 200);
  assert.deepEqual(cleanRes.json().deletedIds, ['e2']);

  // 3. Delete by version 1.3.8 deletes e3
  const verRes = await request('POST', '/api/delete-by-version', {
    headers: { cookie, 'Content-Type': 'application/json' },
    body: { channelId: 'chan-err', version: '1.3.8' },
  });
  assert.equal(verRes.status, 200);
  assert.deepEqual(verRes.json().deletedIds, ['e3']);

  // 4. Create feedback note
  const createRes = await request('POST', '/api/messages', {
    headers: { cookie, 'Content-Type': 'application/json' },
    body: {
      channelId: 'chan-err',
      feedbackType: 'bug',
      appVersion: '1.4.0',
      comment: 'Bug créé depuis dashboard',
    },
  });
  assert.equal(createRes.status, 201);
  const createdId = createRes.json().message.messageId;
  assert.equal(createRes.json().message.kind, 'feedback');

  // 5. Edit note (creates new note + deletes old one)
  const editRes = await request('PUT', `/api/messages/chan-err/${createdId}`, {
    headers: { cookie, 'Content-Type': 'application/json' },
    body: {
      feedbackType: 'feature',
      appVersion: '1.4.1',
      comment: 'Note modifiée',
    },
  });
  assert.equal(editRes.status, 200);
  assert.equal(editRes.json().deletedId, createdId);
  assert.equal(editRes.json().created.feedbackType, 'feature');
  assert.equal(editRes.json().created.summary, 'Note modifiée');
});
