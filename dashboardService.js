const DISCORD_API_BASE = 'https://discord.com/api/v10';
const FEEDBACK_FOOTER = 'LifeFlow Feedback System';
const ERROR_FOOTER_PREFIX = 'LifeFlow ErrorTracking';
const REPORT_FOOTER_PREFIX = 'LifeFlow ErrorBot • Rapport';

/**
 * Nettoie les backticks Markdown simples d'une valeur de champ embed.
 */
function stripBackticks(value) {
  return String(value || '').replace(/^`+|`+$/g, '').trim();
}

/**
 * Extrait la valeur d'un champ d'embed par son nom exact ou partiel.
 */
function getFieldValue(fields, name) {
  if (!Array.isArray(fields)) return '';
  const found = fields.find((f) => f && f.name === name);
  return found && typeof found.value === 'string' ? found.value.trim() : '';
}

/**
 * Parse un message Discord brut en objet structuré pour le dashboard.
 * Conserve systématiquement `messageId` (ID Discord) et `channelId`.
 */
function parseDashboardMessage(message, channelId) {
  const base = {
    messageId: String(message.id),
    channelId: String(channelId),
    timestamp: message.timestamp || (message.embeds?.[0]?.timestamp ?? null),
    author: message.author?.username || 'Webhook / Bot',
    rawContent: typeof message.content === 'string' ? message.content : '',
  };

  const embed = message && Array.isArray(message.embeds) ? message.embeds[0] : null;
  if (!embed) {
    return {
      ...base,
      kind: 'other',
      title: base.author,
      summary: base.rawContent || '(Message vide)',
      severity: 'info',
    };
  }

  const footerText = embed.footer && typeof embed.footer.text === 'string' ? embed.footer.text : '';
  const fields = Array.isArray(embed.fields) ? embed.fields : [];

  if (footerText === FEEDBACK_FOOTER) {
    const title = embed.title || 'Avis utilisateur';
    let feedbackType = 'general';
    if (title.includes('Bug')) feedbackType = 'bug';
    else if (title.includes('Suggestion') || title.includes('Idea')) feedbackType = 'feature';

    const ratingRaw = getFieldValue(fields, 'Évaluation');
    const ratingMatch = ratingRaw.match(/\((\d)\/5\)/);
    const rating = ratingMatch ? Number(ratingMatch[1]) : null;

    const platform = getFieldValue(fields, 'Plateforme / Système');
    const appVersion = stripBackticks(getFieldValue(fields, "Version de l'app"));
    const installationId = stripBackticks(getFieldValue(fields, 'ID Appareil (copier pour répondre)'));
    const comment = getFieldValue(fields, 'Commentaire / Description');

    return {
      ...base,
      kind: 'feedback',
      feedbackType,
      title,
      severity: feedbackType === 'bug' ? 'error' : feedbackType === 'feature' ? 'info' : 'success',
      rating,
      platform,
      appVersion,
      installationId,
      summary: comment || title,
      details: {
        comment,
        ratingRaw,
      },
    };
  }

  if (footerText.startsWith(ERROR_FOOTER_PREFIX)) {
    const title = embed.title || "Signalement d'Erreur";
    const isWarn = title.toLowerCase().includes('warning') || embed.color === 0xf39c12;
    const context = stripBackticks(getFieldValue(fields, 'Contexte / Source')) || 'General';
    const fileLocation = stripBackticks(getFieldValue(fields, 'Fichier / Emplacement'));
    const platform = getFieldValue(fields, 'Plateforme');
    const appVersion = stripBackticks(getFieldValue(fields, "Version de l'app"));
    const installationId = stripBackticks(getFieldValue(fields, 'ID Appareil'));
    const errorMessage = getFieldValue(fields, "Message de l'erreur");
    const occurrences = getFieldValue(fields, 'Occurrences');
    const period = getFieldValue(fields, 'Période observée');
    const stacktrace = getFieldValue(fields, 'Stacktrace');
    const extra = getFieldValue(fields, 'Contexte additionnel (Extra)');
    const errorId = footerText.includes('ID:') ? footerText.split('ID:').pop().trim() : '';

    return {
      ...base,
      kind: 'error',
      severity: isWarn ? 'warn' : 'error',
      title: `[${context}] ${title}`,
      context,
      fileLocation,
      platform,
      appVersion,
      installationId,
      errorId,
      summary: errorMessage || title,
      details: {
        occurrences,
        period,
        stacktrace,
        extra,
      },
    };
  }

  if (footerText.startsWith(REPORT_FOOTER_PREFIX)) {
    return {
      ...base,
      kind: 'report',
      severity: 'info',
      title: embed.title || 'Rapport ErrorBot',
      summary: embed.description || '(Rapport automatique)',
    };
  }

  return {
    ...base,
    kind: 'other',
    severity: 'info',
    title: embed.title || base.author,
    summary: embed.description || base.rawContent || '(Embed)',
  };
}

/**
 * Détermine le salon par défaut (celui dédié aux avis utilisateurs).
 */
function pickDefaultChannelId(channels, explicitFeedbackChannelId) {
  if (explicitFeedbackChannelId) {
    const match = channels.find((c) => c.id === String(explicitFeedbackChannelId));
    if (match) return match.id;
  }

  const byName = channels.find((c) => /\b(avis|feedback|retour|retours)\b/i.test(c.name || ''));
  if (byName) return byName.id;

  return channels[0] ? channels[0].id : null;
}

/**
 * Gère le cache RAM des salons Discord, le rafraîchissement manuel et la suppression confirmée.
 */
function createDashboardManager({
  token,
  channelIds = [],
  feedbackChannelId = null,
  discordRequest,
  fetchImpl = fetch,
}) {
  const configuredIds = Array.from(
    new Set(
      [...channelIds, feedbackChannelId]
        .map((id) => (id ? String(id).trim() : ''))
        .filter(Boolean)
    )
  );

  const channelMetaCache = new Map();
  const messagesCache = new Map(); // channelId -> { messages: [], fetchedAt: string }

  async function ensureChannelMetadata() {
    if (!token) {
      throw new Error('Missing DISCORD_BOT_TOKEN');
    }

    const headers = { Authorization: `Bot ${token}` };
    const results = [];

    for (const id of configuredIds) {
      if (!channelMetaCache.has(id)) {
        let name = `Salon ${id.slice(-4)}`;
        try {
          const res = await discordRequest(
            `${DISCORD_API_BASE}/channels/${id}`,
            { method: 'GET', headers },
            fetchImpl
          );
          if (res.ok) {
            const data = await res.json();
            if (data && data.name) {
              name = `#${data.name}`;
            }
          }
        } catch {
          // Fallback silencieux sur le nom par défaut
        }
        channelMetaCache.set(id, { id, name });
      }
      results.push(channelMetaCache.get(id));
    }

    const defaultChannelId = pickDefaultChannelId(results, feedbackChannelId);
    return results.map((ch) => ({
      ...ch,
      isDefault: ch.id === defaultChannelId,
      cachedCount: messagesCache.has(ch.id) ? messagesCache.get(ch.id).messages.length : null,
      fetchedAt: messagesCache.has(ch.id) ? messagesCache.get(ch.id).fetchedAt : null,
    }));
  }

  async function fetchChannelMessages(channelId, { forceRefresh = false } = {}) {
    const targetId = String(channelId || '');
    if (!configuredIds.includes(targetId)) {
      const err = new Error('Channel not configured');
      err.status = 400;
      throw err;
    }

    if (!forceRefresh && messagesCache.has(targetId)) {
      return {
        channelId: targetId,
        fromCache: true,
        ...messagesCache.get(targetId),
      };
    }

    if (!token) {
      const err = new Error('Missing DISCORD_BOT_TOKEN');
      err.status = 500;
      throw err;
    }

    const headers = { Authorization: `Bot ${token}` };
    const listUrl = `${DISCORD_API_BASE}/channels/${targetId}/messages?limit=100`;
    const listRes = await discordRequest(listUrl, { method: 'GET', headers }, fetchImpl);

    if (!listRes.ok) {
      const err = new Error(`Discord GET messages failed with status ${listRes.status}`);
      err.status = listRes.status;
      throw err;
    }

    const rawMessages = await listRes.json();
    const parsed = Array.isArray(rawMessages)
      ? rawMessages.map((msg) => parseDashboardMessage(msg, targetId))
      : [];

    const entry = {
      messages: parsed,
      fetchedAt: new Date().toISOString(),
    };
    messagesCache.set(targetId, entry);

    return {
      channelId: targetId,
      fromCache: false,
      ...entry,
    };
  }

  async function deleteMessage(channelId, messageId) {
    const targetChannel = String(channelId || '');
    const targetMessage = String(messageId || '');

    if (!configuredIds.includes(targetChannel) || !targetMessage) {
      return { ok: false, status: 400, error: 'Invalid channelId or messageId' };
    }

    if (!token) {
      return { ok: false, status: 500, error: 'Missing DISCORD_BOT_TOKEN' };
    }

    const headers = { Authorization: `Bot ${token}` };
    const deleteUrl = `${DISCORD_API_BASE}/channels/${targetChannel}/messages/${targetMessage}`;
    const deleteRes = await discordRequest(deleteUrl, { method: 'DELETE', headers }, fetchImpl);

    // Ne considérer la suppression réussie qu'après confirmation explicite de Discord
    if (!deleteRes.ok) {
      return {
        ok: false,
        status: deleteRes.status || 502,
        error: `Discord a refusé la suppression (HTTP ${deleteRes.status || 'erreur'})`,
      };
    }

    if (messagesCache.has(targetChannel)) {
      const cached = messagesCache.get(targetChannel);
      cached.messages = cached.messages.filter((m) => m.messageId !== targetMessage);
    }

    return {
      ok: true,
      status: 200,
      deletedId: targetMessage,
      channelId: targetChannel,
    };
  }

  return {
    configuredIds,
    ensureChannelMetadata,
    fetchChannelMessages,
    deleteMessage,
    getCacheSnapshot: () => messagesCache,
  };
}

module.exports = {
  parseDashboardMessage,
  pickDefaultChannelId,
  createDashboardManager,
};
