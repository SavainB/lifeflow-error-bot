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
 * Compare deux chaînes de version (ex: "1.4.0" vs "1.3.7") en ordre décroissant.
 */
function compareVersionsDesc(a, b) {
  const pa = String(a || '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b || '').localeCompare(String(a || ''));
}

/**
 * Calcule les statistiques d'un salon à partir des messages parsés :
 * - Utilisateurs distincts (installationId) pour erreurs/warnings et pour tout le salon
 * - Liste des IDs avec compteurs
 * - Versions présentes et dernier rapport détecté
 */
function computeChannelStats(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const allUsersMap = new Map();
  const errorUsersMap = new Map();
  const versionsMap = new Map();
  let missingIdCount = 0;
  let latestReport = null;

  for (const m of list) {
    if (!m) continue;

    if (m.kind === 'report' && !latestReport) {
      latestReport = {
        messageId: m.messageId,
        channelId: m.channelId,
        title: m.title,
        summary: m.summary,
        timestamp: m.timestamp,
      };
    }

    if (m.appVersion) {
      versionsMap.set(m.appVersion, (versionsMap.get(m.appVersion) || 0) + 1);
    }

    const uid = m.installationId ? String(m.installationId).trim() : '';
    if (!uid) {
      if (m.kind === 'error' || m.kind === 'feedback') {
        missingIdCount += 1;
      }
      continue;
    }

    if (!allUsersMap.has(uid)) {
      allUsersMap.set(uid, {
        id: uid,
        totalCount: 0,
        errorCount: 0,
        warnCount: 0,
        feedbackCount: 0,
      });
    }
    const allEntry = allUsersMap.get(uid);
    allEntry.totalCount += 1;
    if (m.kind === 'error') {
      if (m.severity === 'warn') allEntry.warnCount += 1;
      else allEntry.errorCount += 1;

      if (!errorUsersMap.has(uid)) {
        errorUsersMap.set(uid, { id: uid, count: 0, errorCount: 0, warnCount: 0 });
      }
      const errEntry = errorUsersMap.get(uid);
      errEntry.count += 1;
      if (m.severity === 'warn') errEntry.warnCount += 1;
      else errEntry.errorCount += 1;
    } else if (m.kind === 'feedback') {
      allEntry.feedbackCount += 1;
    }
  }

  const allUsers = Array.from(allUsersMap.values()).sort(
    (a, b) => b.totalCount - a.totalCount || a.id.localeCompare(b.id)
  );
  const errorUsers = Array.from(errorUsersMap.values()).sort(
    (a, b) => b.count - a.count || a.id.localeCompare(b.id)
  );
  const versions = Array.from(versionsMap.entries())
    .map(([version, count]) => ({ version, count }))
    .sort((a, b) => compareVersionsDesc(a.version, b.version));

  return {
    totalMessages: list.length,
    errorUniqueUsersCount: errorUsers.length,
    errorUsers,
    allUniqueUsersCount: allUsers.length,
    allUsers,
    missingIdCount,
    versions,
    latestReport,
  };
}

/**
 * Construit un embed Discord au format exact `LifeFlow Feedback System`.
 */
function buildFeedbackEmbed({
  type = 'general',
  rating = null,
  platform = 'Dashboard Admin',
  appVersion = 'Dashboard',
  installationId = 'dashboard-admin',
  comment = '',
} = {}) {
  let typeLabel = 'Avis Général';
  let embedColor = 0x2ecc71;
  let emojiTitle = '💬';

  if (type === 'bug') {
    typeLabel = 'Signalement de Bug';
    embedColor = 0xe74c3c;
    emojiTitle = '🔴';
  } else if (type === 'feature') {
    typeLabel = 'Suggestion de Fonctionnalité (Idea)';
    embedColor = 0x3498db;
    emojiTitle = '💡';
  }

  const fields = [];
  const parsedRating = Number(rating);
  if (Number.isInteger(parsedRating) && parsedRating >= 1 && parsedRating <= 5) {
    fields.push({
      name: 'Évaluation',
      value: `${'⭐'.repeat(parsedRating)}${'☆'.repeat(5 - parsedRating)} (${parsedRating}/5)`,
      inline: true,
    });
  }

  fields.push(
    {
      name: 'Plateforme / Système',
      value: String(platform || '').trim() || 'Dashboard Admin',
      inline: true,
    },
    {
      name: "Version de l'app",
      value: String(appVersion || '').trim() || 'Dashboard',
      inline: true,
    },
    {
      name: 'ID Appareil (copier pour répondre)',
      value: `\`${String(installationId || '').trim() || 'dashboard-admin'}\``,
      inline: false,
    },
    {
      name: 'Commentaire / Description',
      value: String(comment || '').trim() || '*Aucun commentaire*',
    }
  );

  return {
    title: `${emojiTitle} ${typeLabel}`,
    color: embedColor,
    fields,
    timestamp: new Date().toISOString(),
    footer: {
      text: FEEDBACK_FOOTER,
    },
  };
}

/**
 * Construit le payload Discord pour remplacer une note existante après modification.
 */
function buildEditedPayload(existingMsg, updates = {}) {
  if (!existingMsg || existingMsg.kind === 'feedback' || updates.kind === 'feedback') {
    return {
      embeds: [
        buildFeedbackEmbed({
          type: updates.feedbackType || existingMsg?.feedbackType || 'general',
          rating: updates.rating !== undefined ? updates.rating : existingMsg?.rating,
          platform: updates.platform !== undefined ? updates.platform : existingMsg?.platform,
          appVersion: updates.appVersion !== undefined ? updates.appVersion : existingMsg?.appVersion,
          installationId:
            updates.installationId !== undefined ? updates.installationId : existingMsg?.installationId,
          comment: updates.comment !== undefined ? updates.comment : existingMsg?.summary,
        }),
      ],
    };
  }

  if (existingMsg.kind === 'error') {
    const isWarn = existingMsg.severity === 'warn';
    const context = String(updates.context ?? existingMsg.context ?? 'General').trim() || 'General';
    const title = String(updates.title ?? existingMsg.title ?? "Signalement d'Erreur")
      .replace(/^\[[^\]]+\]\s*/, '')
      .trim();
    const fields = [
      { name: 'Contexte / Source', value: `\`${context}\``, inline: true },
      { name: 'Plateforme', value: String(updates.platform ?? existingMsg.platform ?? 'Inconnue') || 'Inconnue', inline: true },
      { name: "Version de l'app", value: `\`${String(updates.appVersion ?? existingMsg.appVersion ?? '?')}\``, inline: true },
      { name: 'ID Appareil', value: `\`${String(updates.installationId ?? existingMsg.installationId ?? 'inconnu')}\``, inline: false },
      { name: "Message de l'erreur", value: String(updates.comment ?? existingMsg.summary ?? '').trim() || 'Erreur' },
    ];
    if (existingMsg.fileLocation) {
      fields.push({ name: 'Fichier / Emplacement', value: `\`${existingMsg.fileLocation}\``, inline: false });
    }
    if (existingMsg.details?.occurrences) {
      fields.push({ name: 'Occurrences', value: existingMsg.details.occurrences, inline: true });
    }
    if (existingMsg.details?.stacktrace) {
      fields.push({ name: 'Stacktrace', value: existingMsg.details.stacktrace.slice(0, 1000), inline: false });
    }

    return {
      embeds: [
        {
          title: title || "Signalement d'Erreur",
          color: isWarn ? 0xf39c12 : 0xe74c3c,
          fields,
          timestamp: new Date().toISOString(),
          footer: {
            text: existingMsg.errorId
              ? `${ERROR_FOOTER_PREFIX} • ID: ${existingMsg.errorId}`
              : ERROR_FOOTER_PREFIX,
          },
        },
      ],
    };
  }

  return {
    content:
      String(updates.comment ?? updates.content ?? existingMsg.rawContent ?? existingMsg.summary ?? '').trim() ||
      '(Message)',
  };
}

/**
 * Gère le cache RAM des salons Discord, le rafraîchissement manuel et la suppression confirmée.
 */
function createDashboardManager({
  token,
  channelIds = [],
  feedbackChannelId = null,
  reportChannelId = null,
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

  async function createMessage(channelId, payload) {
    const targetChannel = String(channelId || '');
    if (!configuredIds.includes(targetChannel)) {
      return { ok: false, status: 400, error: 'Channel not configured' };
    }
    if (!token) {
      return { ok: false, status: 500, error: 'Missing DISCORD_BOT_TOKEN' };
    }

    const headers = {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    };
    const postUrl = `${DISCORD_API_BASE}/channels/${targetChannel}/messages`;
    const postRes = await discordRequest(
      postUrl,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      fetchImpl
    );

    if (!postRes.ok) {
      return {
        ok: false,
        status: postRes.status || 502,
        error: `Discord a refusé la création (HTTP ${postRes.status || 'erreur'})`,
      };
    }

    const createdRaw = await postRes.json();
    const parsed = parseDashboardMessage(createdRaw, targetChannel);
    if (messagesCache.has(targetChannel)) {
      const cached = messagesCache.get(targetChannel);
      cached.messages = [parsed, ...cached.messages];
      cached.fetchedAt = new Date().toISOString();
    }

    return { ok: true, status: 201, message: parsed };
  }

  async function replaceMessage(channelId, oldMessageId, updates) {
    const targetChannel = String(channelId || '');
    const targetOldId = String(oldMessageId || '');
    if (!configuredIds.includes(targetChannel) || !targetOldId) {
      return { ok: false, status: 400, error: 'Invalid channelId or messageId' };
    }

    let existingMsg = null;
    if (messagesCache.has(targetChannel)) {
      existingMsg = messagesCache.get(targetChannel).messages.find((m) => m.messageId === targetOldId) || null;
    }
    if (!existingMsg) {
      const fetched = await fetchChannelMessages(targetChannel, { forceRefresh: true });
      existingMsg = fetched.messages.find((m) => m.messageId === targetOldId) || null;
    }

    const payload = buildEditedPayload(existingMsg, updates);
    const created = await createMessage(targetChannel, payload);
    if (!created.ok) {
      return created;
    }

    const deleted = await deleteMessage(targetChannel, targetOldId);
    return {
      ok: true,
      status: 200,
      created: created.message,
      deletedId: deleted.ok ? targetOldId : null,
      deleteWarning: deleted.ok ? null : deleted.error,
    };
  }

  async function deleteMessagesBatch(channelId, messageIds = [], { delayMs = 200 } = {}) {
    const targetChannel = String(channelId || '');
    if (!configuredIds.includes(targetChannel)) {
      return { ok: false, status: 400, error: 'Channel not configured' };
    }
    const ids = Array.from(new Set((Array.isArray(messageIds) ? messageIds : []).map(String).filter(Boolean)));
    const deletedIds = [];
    const failed = [];

    for (const id of ids) {
      const res = await deleteMessage(targetChannel, id);
      if (res.ok) {
        deletedIds.push(id);
      } else {
        failed.push({ id, error: res.error });
      }
      if (delayMs > 0 && ids.length > 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    return {
      ok: failed.length === 0,
      status: 200,
      deletedCount: deletedIds.length,
      deletedIds,
      failed,
    };
  }

  async function fetchLatestReport(preferredChannelId) {
    const checkChannels = Array.from(
      new Set([preferredChannelId, reportChannelId, ...configuredIds].filter(Boolean).map(String))
    );

    for (const chId of checkChannels) {
      if (messagesCache.has(chId)) {
        const found = messagesCache.get(chId).messages.find((m) => m.kind === 'report');
        if (found) return found;
      }
    }

    if (!token) return null;
    const targetReportChannel = reportChannelId ? String(reportChannelId) : preferredChannelId ? String(preferredChannelId) : null;
    if (!targetReportChannel) return null;

    try {
      const headers = { Authorization: `Bot ${token}` };
      const listUrl = `${DISCORD_API_BASE}/channels/${targetReportChannel}/messages?limit=25`;
      const res = await discordRequest(listUrl, { method: 'GET', headers }, fetchImpl);
      if (!res.ok) return null;
      const raw = await res.json();
      if (!Array.isArray(raw)) return null;
      for (const msg of raw) {
        const parsed = parseDashboardMessage(msg, targetReportChannel);
        if (parsed.kind === 'report') return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }

  return {
    configuredIds,
    ensureChannelMetadata,
    fetchChannelMessages,
    deleteMessage,
    createMessage,
    replaceMessage,
    deleteMessagesBatch,
    fetchLatestReport,
    getCacheSnapshot: () => messagesCache,
  };
}

module.exports = {
  parseDashboardMessage,
  pickDefaultChannelId,
  computeChannelStats,
  buildFeedbackEmbed,
  buildEditedPayload,
  createDashboardManager,
};
