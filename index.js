const http = require('node:http');

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const LIFEFLOW_FOOTER_PREFIX = 'LifeFlow ErrorTracking';
const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_DELETE_DELAY_MS = 350;

/**
 * Pause execution for a given number of milliseconds.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract a deterministic signature from a LifeFlow ErrorTracking Discord message.
 * Returns null for any message that is not a LifeFlow ErrorTracking embed.
 */
function extractErrorSignature(message) {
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

  if (!contextField || !messageField) {
    return null;
  }

  const cleanContext = String(contextField.value || '').trim();
  const cleanMessage = String(messageField.value || '').trim();
  if (!cleanContext || !cleanMessage) {
    return null;
  }

  return `${cleanContext}::${cleanMessage}`;
}

/**
 * Given a list of Discord messages, keeps the oldest occurrence per signature
 * and returns the IDs of all newer duplicate messages to delete.
 */
function findDuplicateMessageIds(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  // Sort oldest-first using Discord snowflake IDs (or timestamp fallback).
  const sorted = [...messages].sort((a, b) => {
    try {
      const diff = BigInt(a.id) - BigInt(b.id);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    } catch {
      return new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime();
    }
  });

  const seenSignatures = new Set();
  const duplicateIds = [];

  for (const msg of sorted) {
    const signature = extractErrorSignature(msg);
    if (!signature) {
      continue;
    }

    if (seenSignatures.has(signature)) {
      duplicateIds.push(msg.id);
    } else {
      seenSignatures.add(signature);
    }
  }

  return duplicateIds;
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
 * Fetch the latest 100 messages from the error channel and delete duplicate embeds.
 */
async function cleanChannel({
  token,
  channelId,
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
  const duplicateIds = findDuplicateMessageIds(messages);

  let deletedCount = 0;
  for (const messageId of duplicateIds) {
    const deleteUrl = `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`;
    const deleteRes = await discordRequest(deleteUrl, { method: 'DELETE', headers }, fetchImpl);
    if (deleteRes.ok || deleteRes.status === 404) {
      deletedCount += 1;
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  return {
    scanned: Array.isArray(messages) ? messages.length : 0,
    duplicatesFound: duplicateIds.length,
    deleted: deletedCount,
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
 * Fetch the latest 100 messages from one or more error channels and delete duplicate embeds.
 */
async function cleanChannels({
  token,
  channelIds,
  fetchImpl = fetch,
  delayMs = DEFAULT_DELETE_DELAY_MS,
}) {
  const ids = parseChannelIds(channelIds);
  if (!token || ids.length === 0) {
    throw new Error('Missing DISCORD_BOT_TOKEN or DISCORD_CHANNEL_IDS / DISCORD_CHANNEL_ID');
  }

  let totalScanned = 0;
  let totalDuplicatesFound = 0;
  let totalDeleted = 0;

  for (const channelId of ids) {
    const stats = await cleanChannel({ token, channelId, fetchImpl, delayMs });
    totalScanned += stats.scanned;
    totalDuplicatesFound += stats.duplicatesFound;
    totalDeleted += stats.deleted;
  }

  return {
    channels: ids.length,
    scanned: totalScanned,
    duplicatesFound: totalDuplicatesFound,
    deleted: totalDeleted,
  };
}

/**
 * Create the HTTP server with /health and /wake endpoints protected by a cooldown lock.
 */
function createBotServer({
  token = process.env.DISCORD_BOT_TOKEN,
  channelIds = process.env.DISCORD_CHANNEL_IDS || process.env.DISCORD_CHANNEL_ID,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  delayMs = DEFAULT_DELETE_DELAY_MS,
  fetchImpl = fetch,
  nowImpl = () => Date.now(),
} = {}) {
  let isCleaning = false;
  let lastRunAt = 0;

  const triggerCleanup = () => {
    const now = nowImpl();
    if (isCleaning || now - lastRunAt < cooldownMs) {
      return false;
    }

    isCleaning = true;
    lastRunAt = now;

    cleanChannels({ token, channelIds, fetchImpl, delayMs })
      .then((stats) => {
        console.log(
          `[ErrorBot] Cleaned ${stats.channels} channel(s): scanned=${stats.scanned}, deleted=${stats.deleted}`
        );
      })
      .catch((err) => {
        console.error('[ErrorBot] Cleanup failed:', err.message);
      })
      .finally(() => {
        isCleaning = false;
      });

    return true;
  };

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (pathname === '/wake') {
      const started = triggerCleanup();
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: started ? 'cleaning_started' : 'skipped_cooldown' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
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
  extractErrorSignature,
  findDuplicateMessageIds,
  parseChannelIds,
  cleanChannel,
  cleanChannels,
  createBotServer,
};
