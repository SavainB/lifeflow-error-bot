const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  SESSION_COOKIE_NAME,
  verifyPassword,
  isAuthConfigured,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  buildSessionCookie,
  readJsonBody,
} = require('./auth');
const {
  createDashboardManager,
  computeChannelStats,
  buildFeedbackEmbed,
} = require('./dashboardService');

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const LIFEFLOW_FOOTER_PREFIX = 'LifeFlow ErrorTracking';
const REPORT_FOOTER_PREFIX = 'LifeFlow ErrorBot • Rapport';
const REPORT_BATCH_SIZE = 10;
const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_DELETE_DELAY_MS = 350;

/**
 * Pause execution for a given number of milliseconds.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse a semantic version string (e.g. "`v1.3.7`", "v1.3.7", "1.4.0") into components.
 */
function parseVersion(raw) {
  if (!raw) return null;
  const match = String(raw).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if ([major, minor, patch].some((n) => Number.isNaN(n))) return null;
  return { major, minor, patch, label: `${major}.${minor}.${patch}` };
}

/**
 * Convert a parsed version to a comparable numeric score for N - 2 comparisons
 * (e.g. 1.3.7 -> 137, 1.4.0 -> 140 so 1.4.0 - 2 = 1.3.8).
 */
function versionToScore(parsed) {
  if (!parsed) return null;
  return parsed.major * 100 + parsed.minor * 10 + parsed.patch;
}

/**
 * Extract structured info from a LifeFlow ErrorTracking Discord message.
 * Returns null for human messages, report embeds, or any non-LifeFlow message.
 */
function extractErrorInfo(message) {
  const embed = message && Array.isArray(message.embeds) ? message.embeds[0] : null;
  if (!embed || !embed.footer || typeof embed.footer.text !== 'string') {
    return null;
  }

  if (!embed.footer.text.startsWith(LIFEFLOW_FOOTER_PREFIX)) {
    return null;
  }

  const fields = Array.isArray(embed.fields) ? embed.fields : [];
  const contextField = fields.find((f) => f && f.name === 'Contexte / Source');
  const messageField = fields.find((f) => f && f.name === "Message de l'erreur");
  const versionField = fields.find((f) => f && f.name === "Version de l'app");

  const cleanContext = contextField ? String(contextField.value || '').trim() : '';
  const cleanMessage = messageField ? String(messageField.value || '').trim() : '';
  const parsedVersion = versionField ? parseVersion(versionField.value) : null;

  const signature =
    cleanContext && cleanMessage ? `${cleanContext}::${cleanMessage}` : null;

  return {
    signature,
    context: cleanContext.replace(/`/g, '') || 'General',
    errorMessage: cleanMessage || 'Message inconnu',
    version: parsedVersion,
  };
}

/**
 * Extract a deterministic signature from a LifeFlow ErrorTracking Discord message.
 * Returns null for any message that is not a LifeFlow ErrorTracking embed.
 */
function extractErrorSignature(message) {
  const info = extractErrorInfo(message);
  return info ? info.signature : null;
}

/**
 * Sort Discord messages oldest-first using snowflake IDs (or timestamp fallback).
 */
function sortMessagesOldestFirst(messages) {
  return [...messages].sort((a, b) => {
    try {
      const diff = BigInt(a.id) - BigInt(b.id);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    } catch {
      return new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime();
    }
  });
}

/**
 * Given a list of Discord messages, identifies:
 * - outdated LifeFlow ErrorTracking embeds (version <= N - 2)
 * - duplicate LifeFlow ErrorTracking embeds (keeps the oldest occurrence per signature)
 */
function findDeletableMessages(messages, { currentVersion } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { duplicateIds: [], outdatedIds: [], itemsToDelete: [] };
  }

  const sorted = sortMessagesOldestFirst(messages);

  let targetScore = null;
  if (currentVersion) {
    targetScore = versionToScore(parseVersion(currentVersion));
  } else {
    for (const msg of sorted) {
      const info = extractErrorInfo(msg);
      const score = info && info.version ? versionToScore(info.version) : null;
      if (score !== null && (targetScore === null || score > targetScore)) {
        targetScore = score;
      }
    }
  }

  const minAllowedScore = targetScore !== null ? targetScore - 1 : null;
  const seenSignatures = new Set();
  const duplicateIds = [];
  const outdatedIds = [];
  const itemsToDelete = [];

  for (const msg of sorted) {
    const info = extractErrorInfo(msg);
    if (!info) {
      continue;
    }

    const msgScore = info.version ? versionToScore(info.version) : null;
    if (minAllowedScore !== null && msgScore !== null && msgScore < minAllowedScore) {
      outdatedIds.push(msg.id);
      itemsToDelete.push({
        id: msg.id,
        reason: 'version <= N-2',
        version: info.version ? info.version.label : '?',
        context: info.context,
        errorMessage: info.errorMessage,
      });
      continue;
    }

    if (!info.signature) {
      continue;
    }

    if (seenSignatures.has(info.signature)) {
      duplicateIds.push(msg.id);
      itemsToDelete.push({
        id: msg.id,
        reason: 'doublon',
        version: info.version ? info.version.label : '?',
        context: info.context,
        errorMessage: info.errorMessage,
      });
    } else {
      seenSignatures.add(info.signature);
    }
  }

  return { duplicateIds, outdatedIds, itemsToDelete };
}

/**
 * Backward-compatible helper returning only duplicate message IDs.
 */
function findDuplicateMessageIds(messages) {
  return findDeletableMessages(messages).duplicateIds;
}

/**
 * Format a single deleted error item as a compact one-line summary for Discord reports.
 */
function formatDeletedLine(item) {
  const cleanMsg = String(item.errorMessage || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const cleanCtx = String(item.context || 'General').slice(0, 30);
  const versionLabel = item.version && item.version !== '?' ? `v${item.version}` : 'v?';
  return `[${item.reason} | ${versionLabel} | ${cleanCtx}] ${cleanMsg}`;
}

/**
 * Find the most recent active (not yet 10/10) report message posted by this bot.
 */
function findActiveReportMessage(messages) {
  if (!Array.isArray(messages)) return null;
  const sortedNewestFirst = [...sortMessagesOldestFirst(messages)].reverse();

  for (const msg of sortedNewestFirst) {
    const embed = msg && Array.isArray(msg.embeds) ? msg.embeds[0] : null;
    if (!embed || !embed.footer || typeof embed.footer.text !== 'string') {
      continue;
    }
    if (!embed.footer.text.startsWith(REPORT_FOOTER_PREFIX)) {
      continue;
    }

    const lines = String(embed.description || '')
      .split('\n')
      .map((line) => line.replace(/^\d+\.\s*/, '').trim())
      .filter(Boolean);

    if (lines.length < REPORT_BATCH_SIZE) {
      return { id: msg.id, lines };
    }
    return null;
  }

  return null;
}

/**
 * Build a Discord report embed for a batch of up to 10 deleted error lines.
 */
function buildReportEmbed(lines) {
  const count = lines.length;
  const isComplete = count >= REPORT_BATCH_SIZE;
  const description = lines
    .map((line, index) => `${index + 1}. ${line}`)
    .join('\n')
    .slice(0, 4000);

  return {
    title: isComplete
      ? `🧹 Rapport de nettoyage (${count}/${REPORT_BATCH_SIZE} — Complet)`
      : `🧹 Rapport de nettoyage (${count}/${REPORT_BATCH_SIZE} — En cours)`,
    color: isComplete ? 0x2ecc71 : 0x3498db,
    description,
    timestamp: new Date().toISOString(),
    footer: {
      text: `${REPORT_FOOTER_PREFIX} (${count}/${REPORT_BATCH_SIZE})`,
    },
  };
}

/**
 * Perform a Discord REST API request with automatic 429 rate-limit retry.
 */
async function discordRequest(url, options, fetchImpl = fetch) {
  const response = await fetchImpl(url, options);

  if (response.status === 429) {
    let retryAfterMs = 1000;
    try {
      const data = await response.json();
      if (typeof data.retry_after === 'number') {
        retryAfterMs = Math.min(Math.ceil(data.retry_after * 1000), 10_000);
      }
    } catch {
      // Fallback to default 1s delay
    }
    await sleep(retryAfterMs);
    return fetchImpl(url, options);
  }

  return response;
}

/**
 * Append deleted error summaries into Discord report messages (up to 10 items per message),
 * editing the latest incomplete report message via PATCH or creating a new one via POST.
 */
async function upsertReportMessages({
  token,
  reportChannelId,
  existingMessages,
  deletedItems,
  fetchImpl = fetch,
}) {
  if (!deletedItems || deletedItems.length === 0) {
    return 0;
  }

  const headers = {
    Authorization: `Bot ${token}`,
    'Content-Type': 'application/json',
  };

  let messagesForReport = existingMessages;
  if (!Array.isArray(messagesForReport)) {
    const listUrl = `${DISCORD_API_BASE}/channels/${reportChannelId}/messages?limit=25`;
    const listRes = await discordRequest(listUrl, { method: 'GET', headers: { Authorization: `Bot ${token}` } }, fetchImpl);
    messagesForReport = listRes.ok ? await listRes.json() : [];
  }

  const newLines = deletedItems.map(formatDeletedLine);
  let cursor = 0;
  let updates = 0;

  const activeReport = findActiveReportMessage(messagesForReport);
  if (activeReport) {
    const spaceLeft = REPORT_BATCH_SIZE - activeReport.lines.length;
    const slice = newLines.slice(0, spaceLeft);
    cursor += slice.length;
    const mergedLines = [...activeReport.lines, ...slice];
    const patchUrl = `${DISCORD_API_BASE}/channels/${reportChannelId}/messages/${activeReport.id}`;
    const patchRes = await discordRequest(
      patchUrl,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ embeds: [buildReportEmbed(mergedLines)] }),
      },
      fetchImpl
    );
    if (patchRes.ok) {
      updates += 1;
    }
  }

  while (cursor < newLines.length) {
    const chunk = newLines.slice(cursor, cursor + REPORT_BATCH_SIZE);
    cursor += chunk.length;
    const postUrl = `${DISCORD_API_BASE}/channels/${reportChannelId}/messages`;
    const postRes = await discordRequest(
      postUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ embeds: [buildReportEmbed(chunk)] }),
      },
      fetchImpl
    );
    if (postRes.ok) {
      updates += 1;
    }
  }

  return updates;
}

/**
 * Fetch the latest 100 messages from the error channel, delete duplicates & outdated versions,
 * and persist a summary in Discord report messages (10 items per message).
 */
async function cleanChannel({
  token,
  channelId,
  reportChannelId,
  currentVersion,
  fetchImpl = fetch,
  delayMs = DEFAULT_DELETE_DELAY_MS,
}) {
  if (!token || !channelId) {
    throw new Error('Missing DISCORD_BOT_TOKEN or DISCORD_CHANNEL_ID');
  }

  const headers = {
    Authorization: `Bot ${token}`,
  };

  const listUrl = `${DISCORD_API_BASE}/channels/${channelId}/messages?limit=100`;
  const listRes = await discordRequest(listUrl, { method: 'GET', headers }, fetchImpl);

  if (!listRes.ok) {
    throw new Error(`Discord GET messages failed with status ${listRes.status}`);
  }

  const messages = await listRes.json();
  const { duplicateIds, outdatedIds, itemsToDelete } = findDeletableMessages(messages, {
    currentVersion,
  });

  const actuallyDeleted = [];
  for (const item of itemsToDelete) {
    const deleteUrl = `${DISCORD_API_BASE}/channels/${channelId}/messages/${item.id}`;
    const deleteRes = await discordRequest(deleteUrl, { method: 'DELETE', headers }, fetchImpl);
    if (deleteRes.ok || deleteRes.status === 404) {
      actuallyDeleted.push(item);
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  const targetReportChannel = reportChannelId || channelId;
  const reportUpdates = await upsertReportMessages({
    token,
    reportChannelId: targetReportChannel,
    existingMessages: targetReportChannel === channelId ? messages : null,
    deletedItems: actuallyDeleted,
    fetchImpl,
  });

  return {
    scanned: Array.isArray(messages) ? messages.length : 0,
    duplicatesFound: duplicateIds.length,
    outdatedFound: outdatedIds.length,
    deleted: actuallyDeleted.length,
    reportUpdates,
  };
}

/**
 * Parse a comma-separated list of Discord channel IDs.
 */
function parseChannelIds(rawIds) {
  if (Array.isArray(rawIds)) {
    return rawIds.map((id) => String(id).trim()).filter(Boolean);
  }
  return String(rawIds || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * Fetch the latest 100 messages from one or more error channels and clean them.
 */
async function cleanChannels({
  token,
  channelIds,
  reportChannelId,
  currentVersion,
  fetchImpl = fetch,
  delayMs = DEFAULT_DELETE_DELAY_MS,
}) {
  const ids = parseChannelIds(channelIds);
  if (!token || ids.length === 0) {
    throw new Error('Missing DISCORD_BOT_TOKEN or DISCORD_CHANNEL_IDS / DISCORD_CHANNEL_ID');
  }

  let totalScanned = 0;
  let totalDuplicatesFound = 0;
  let totalOutdatedFound = 0;
  let totalDeleted = 0;
  let totalReportUpdates = 0;

  for (const channelId of ids) {
    const stats = await cleanChannel({
      token,
      channelId,
      reportChannelId,
      currentVersion,
      fetchImpl,
      delayMs,
    });
    totalScanned += stats.scanned;
    totalDuplicatesFound += stats.duplicatesFound;
    totalOutdatedFound += stats.outdatedFound;
    totalDeleted += stats.deleted;
    totalReportUpdates += stats.reportUpdates;
  }

  return {
    channels: ids.length,
    scanned: totalScanned,
    duplicatesFound: totalDuplicatesFound,
    outdatedFound: totalOutdatedFound,
    deleted: totalDeleted,
    reportUpdates: totalReportUpdates,
  };
}

/**
 * Create the HTTP server with /health and /wake endpoints protected by a cooldown lock.
 */
function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function createBotServer({
  token = process.env.DISCORD_BOT_TOKEN,
  channelIds = process.env.DISCORD_CHANNEL_IDS || process.env.DISCORD_CHANNEL_ID,
  feedbackChannelId = process.env.DISCORD_FEEDBACK_CHANNEL_ID,
  reportChannelId = process.env.DISCORD_REPORT_CHANNEL_ID,
  currentVersion = process.env.CURRENT_APP_VERSION,
  dashboardPassword = process.env.DASHBOARD_PASSWORD,
  dashboardPasswordHash = process.env.DASHBOARD_PASSWORD_HASH,
  sessionSecret = process.env.DASHBOARD_SESSION_SECRET,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  delayMs = DEFAULT_DELETE_DELAY_MS,
  fetchImpl = fetch,
  nowImpl = () => Date.now(),
} = {}) {
  let isCleaning = false;
  let lastRunAt = 0;
  let lastRun = null;

  const authCreds = { password: dashboardPassword, passwordHash: dashboardPasswordHash };
  const effectiveSecret =
    sessionSecret || dashboardPassword || dashboardPasswordHash || crypto.randomBytes(32).toString('hex');

  const dashboard = createDashboardManager({
    token,
    channelIds: parseChannelIds(channelIds),
    feedbackChannelId,
    reportChannelId,
    discordRequest,
    fetchImpl,
  });

  const isRequestAuthenticated = (req) => {
    const cookies = parseCookies(req.headers?.cookie);
    const tokenVal = cookies[SESSION_COOKIE_NAME];
    return verifySessionToken(tokenVal, effectiveSecret, { now: nowImpl() });
  };

  const requireAuth = (req, res) => {
    if (!isAuthConfigured(authCreds)) {
      sendJson(res, 503, {
        error: 'DASHBOARD_PASSWORD non configuré sur le serveur Render.',
        code: 'AUTH_NOT_CONFIGURED',
      });
      return false;
    }
    if (!isRequestAuthenticated(req)) {
      sendJson(res, 401, { error: 'Authentification requise', code: 'UNAUTHORIZED' });
      return false;
    }
    return true;
  };

  const runCleanup = () => {
    const now = nowImpl();
    if (isCleaning || now - lastRunAt < cooldownMs) {
      return { started: false, promise: null };
    }

    isCleaning = true;
    lastRunAt = now;

    const promise = cleanChannels({
      token,
      channelIds,
      reportChannelId,
      currentVersion,
      fetchImpl,
      delayMs,
    })
      .then((stats) => {
        lastRun = {
          at: new Date(now).toISOString(),
          status: 'ok',
          stats,
          error: null,
        };
        console.log(
          `[ErrorBot] Cleaned ${stats.channels} channel(s): scanned=${stats.scanned}, deleted=${stats.deleted} (dup=${stats.duplicatesFound}, outdated=${stats.outdatedFound})`
        );
        return { ok: true, stats };
      })
      .catch((err) => {
        lastRun = {
          at: new Date(now).toISOString(),
          status: 'error',
          stats: null,
          error: err.message,
        };
        console.error('[ErrorBot] Cleanup failed:', err.message);
        return { ok: false, error: err.message };
      })
      .finally(() => {
        isCleaning = false;
      });

    return { started: true, promise };
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/health') {
      sendJson(res, 200, {
        status: 'ok',
        config: {
          hasToken: Boolean(token),
          channelsCount: dashboard.configuredIds.length,
          currentVersion: currentVersion || 'auto',
          reportChannelId: reportChannelId || 'same',
          dashboardAuthConfigured: isAuthConfigured(authCreds),
        },
        lastRun,
      });
      return;
    }

    if (pathname === '/wake') {
      const isSync = urlObj.searchParams.get('sync') === '1';
      const { started, promise } = runCleanup();

      if (!isSync || !started || !promise) {
        sendJson(res, 202, { status: started ? 'cleaning_started' : 'skipped_cooldown' });
        return;
      }

      promise.then((result) => {
        sendJson(
          res,
          result.ok ? 200 : 500,
          result.ok ? { status: 'cleaned', stats: result.stats } : { status: 'error', error: result.error }
        );
      });
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
      const htmlPath = path.join(__dirname, 'dashboard.html');
      fs.readFile(htmlPath, 'utf8', (err, html) => {
        if (err) {
          sendJson(res, 500, { error: 'Dashboard UI introuvable' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/login') {
      if (!isAuthConfigured(authCreds)) {
        sendJson(res, 503, { error: 'DASHBOARD_PASSWORD non configuré sur le serveur Render.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        if (!verifyPassword(body.password, authCreds)) {
          sendJson(res, 401, { error: 'Mot de passe incorrect' });
          return;
        }
        const sessionToken = createSessionToken(effectiveSecret, { now: nowImpl() });
        const isHttps = req.headers['x-forwarded-proto'] === 'https';
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildSessionCookie(sessionToken, { isHttps }) }
        );
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/logout') {
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildSessionCookie('', { isHttps, maxAgeSec: 0 }) }
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/channels') {
      if (!requireAuth(req, res)) return;
      try {
        const channels = await dashboard.ensureChannelMetadata();
        const defaultCh = channels.find((c) => c.isDefault) || channels[0] || null;
        sendJson(res, 200, {
          channels,
          defaultChannelId: defaultCh ? defaultCh.id : null,
        });
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/messages') {
      if (!requireAuth(req, res)) return;
      try {
        const channels = await dashboard.ensureChannelMetadata();
        const defaultCh = channels.find((c) => c.isDefault) || channels[0] || null;
        const requestedId = urlObj.searchParams.get('channelId') || (defaultCh && defaultCh.id);
        if (!requestedId) {
          sendJson(res, 400, { error: 'Aucun salon Discord configuré' });
          return;
        }
        const data = await dashboard.fetchChannelMessages(requestedId, { forceRefresh: false });
        const stats = computeChannelStats(data.messages);
        const latestReport = stats.latestReport || (await dashboard.fetchLatestReport(requestedId));
        sendJson(res, 200, { ...data, stats, latestReport });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/refresh') {
      if (!requireAuth(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const channels = await dashboard.ensureChannelMetadata();
        const defaultCh = channels.find((c) => c.isDefault) || channels[0] || null;
        const requestedId =
          body.channelId || urlObj.searchParams.get('channelId') || (defaultCh && defaultCh.id);
        if (!requestedId) {
          sendJson(res, 400, { error: 'Aucun salon Discord configuré' });
          return;
        }
        const data = await dashboard.fetchChannelMessages(requestedId, { forceRefresh: true });
        const stats = computeChannelStats(data.messages);
        const latestReport = stats.latestReport || (await dashboard.fetchLatestReport(requestedId));
        sendJson(res, 200, { ...data, stats, latestReport });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.message });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/latest-report') {
      if (!requireAuth(req, res)) return;
      try {
        const preferredId = urlObj.searchParams.get('channelId');
        const latestReport = await dashboard.fetchLatestReport(preferredId);
        sendJson(res, 200, { latestReport });
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/messages') {
      if (!requireAuth(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const channels = await dashboard.ensureChannelMetadata();
        const defaultCh = channels.find((c) => c.isDefault) || channels[0] || null;
        const targetChannelId = body.channelId || (defaultCh && defaultCh.id);
        if (!targetChannelId) {
          sendJson(res, 400, { error: 'Aucun salon Discord configuré' });
          return;
        }
        const payload = body.content
          ? { content: String(body.content) }
          : {
              embeds: [
                buildFeedbackEmbed({
                  type: body.feedbackType || body.type || 'general',
                  rating: body.rating,
                  platform: body.platform,
                  appVersion: body.appVersion,
                  installationId: body.installationId,
                  comment: body.comment,
                }),
              ],
            };
        const result = await dashboard.createMessage(targetChannelId, payload);
        sendJson(res, result.ok ? 201 : result.status || 500, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'PUT' && pathname.startsWith('/api/messages/')) {
      if (!requireAuth(req, res)) return;
      const parts = pathname.slice('/api/messages/'.length).split('/').filter(Boolean);
      if (parts.length !== 2) {
        sendJson(res, 400, { error: 'Format attendu : /api/messages/:channelId/:messageId' });
        return;
      }
      const [targetChannelId, targetMessageId] = parts.map(decodeURIComponent);
      try {
        const body = await readJsonBody(req);
        const result = await dashboard.replaceMessage(targetChannelId, targetMessageId, body);
        sendJson(res, result.ok ? 200 : result.status || 500, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'DELETE' && pathname.startsWith('/api/messages/')) {
      if (!requireAuth(req, res)) return;
      const parts = pathname.slice('/api/messages/'.length).split('/').filter(Boolean);
      if (parts.length !== 2) {
        sendJson(res, 400, { error: 'Format attendu : /api/messages/:channelId/:messageId' });
        return;
      }
      const [targetChannelId, targetMessageId] = parts.map(decodeURIComponent);
      try {
        const result = await dashboard.deleteMessage(targetChannelId, targetMessageId);
        sendJson(res, result.ok ? 200 : result.status || 500, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/clean/preview') {
      if (!requireAuth(req, res)) return;
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        if (!token) {
          sendJson(res, 500, { error: 'Missing DISCORD_BOT_TOKEN' });
          return;
        }
        const targetIds = body.channelId
          ? [String(body.channelId)]
          : parseChannelIds(channelIds);
        const headers = { Authorization: `Bot ${token}` };
        const previewItems = [];

        for (const chId of targetIds) {
          const listUrl = `${DISCORD_API_BASE}/channels/${chId}/messages?limit=100`;
          const listRes = await discordRequest(listUrl, { method: 'GET', headers }, fetchImpl);
          if (!listRes.ok) {
            sendJson(res, listRes.status || 502, {
              error: `Discord GET messages failed (${listRes.status})`,
            });
            return;
          }
          const rawMessages = await listRes.json();
          const { itemsToDelete } = findDeletableMessages(rawMessages, { currentVersion });
          for (const item of itemsToDelete) {
            const rawMatch = Array.isArray(rawMessages)
              ? rawMessages.find((m) => m.id === item.id)
              : null;
            previewItems.push({
              ...item,
              channelId: chId,
              timestamp: rawMatch ? rawMatch.timestamp : null,
            });
          }
        }

        sendJson(res, 200, { ok: true, items: previewItems });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/delete-by-version') {
      if (!requireAuth(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const targetChannelId = body.channelId ? String(body.channelId) : '';
        if (!targetChannelId) {
          sendJson(res, 400, { ok: false, error: 'channelId requis' });
          return;
        }

        let targetMessageIds = Array.isArray(body.messageIds) ? body.messageIds : null;
        if (!targetMessageIds && body.version) {
          const targetVer = String(body.version).replace(/^v/i, '').trim();
          const data = await dashboard.fetchChannelMessages(targetChannelId, { forceRefresh: false });
          targetMessageIds = data.messages
            .filter((m) => String(m.appVersion || '').replace(/^v/i, '').trim() === targetVer)
            .map((m) => m.messageId);
        }

        if (!targetMessageIds || targetMessageIds.length === 0) {
          sendJson(res, 200, { ok: true, deletedCount: 0, deletedIds: [], failed: [] });
          return;
        }

        const result = await dashboard.deleteMessagesBatch(targetChannelId, targetMessageIds, {
          delayMs,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/clean') {
      if (!requireAuth(req, res)) return;
      const body = await readJsonBody(req).catch(() => ({}));
      if (body && Array.isArray(body.messageIds) && body.channelId) {
        if (body.messageIds.length === 0) {
          sendJson(res, 200, { ok: true, stats: { deleted: 0 } });
          return;
        }
        const batchRes = await dashboard.deleteMessagesBatch(body.channelId, body.messageIds, {
          delayMs,
        });
        if (batchRes.deletedIds.length > 0 && Array.isArray(body.items)) {
          const deletedSet = new Set(batchRes.deletedIds);
          const deletedItems = body.items.filter((it) => deletedSet.has(it.id));
          if (deletedItems.length > 0) {
            await upsertReportMessages({
              token,
              reportChannelId: reportChannelId || body.channelId,
              existingMessages: null,
              deletedItems,
              fetchImpl,
            }).catch(() => {});
          }
        }
        sendJson(res, 200, {
          ok: batchRes.ok,
          stats: { deleted: batchRes.deletedCount },
          deletedIds: batchRes.deletedIds,
          failed: batchRes.failed,
        });
        return;
      }

      const { started, promise } = runCleanup();
      if (!started || !promise) {
        sendJson(res, 429, { status: 'skipped_cooldown', error: 'Cooldown actif (10s), réessaie dans un instant.' });
        return;
      }
      const result = await promise;
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const server = createBotServer();
  server.listen(port, () => {
    console.log(`[ErrorBot] Listening on port ${port}`);
  });
}

module.exports = {
  parseVersion,
  versionToScore,
  extractErrorInfo,
  extractErrorSignature,
  findDeletableMessages,
  findDuplicateMessageIds,
  formatDeletedLine,
  findActiveReportMessage,
  buildReportEmbed,
  upsertReportMessages,
  parseChannelIds,
  cleanChannel,
  cleanChannels,
  createBotServer,
};
