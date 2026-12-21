# LifeFlow Discord Error Bot

Bot REST ultra-léger (zéro dépendance, zéro base de données) qui nettoie les embeds d'erreurs `LifeFlow ErrorTracking` dans Discord.

## Fonctionnement

- `GET /health` : vérifie que le serveur est actif et affiche la configuration (`hasToken`, `channelsCount`, `currentVersion`) ainsi que le résultat/erreur du dernier nettoyage (`lastRun`).
- `GET /wake` : réveille le bot (appelé en *fire-and-forget* par `DiscordWebhookSender.ts`), lit les 100 derniers messages du salon et supprime :
  1. Les doublons d'embeds `LifeFlow ErrorTracking` (en conservant le message le plus ancien).
  2. Les embeds `LifeFlow ErrorTracking` dont la version est `<= N - 2` (ex. en `1.3.7`, conserve `1.3.7` et `1.3.6`, supprime `1.3.5` et moins ; en `1.4.0`, conserve `1.4.0` et `1.3.9`, supprime `1.3.8` et moins).
  - Les messages humains et autres embeds ne sont jamais supprimés.
  - Ajoute `?sync=1` (`/wake?sync=1`) pour attendre la fin du nettoyage et obtenir le JSON complet en réponse.
- **Rapports persistants sur Discord (10/10)** : dès qu'au moins 1 erreur est supprimée, le bot met à jour (via `PATCH`) son dernier message de rapport Discord jusqu'à atteindre **10 erreurs** (avec raison, version, contexte et extrait du message), puis ouvre un nouveau message de rapport. Rien n'est perdu même si Render s'endort.
- Protégé par un verrou anti-spam (cooldown de 10 secondes) pour éviter les rate-limits Discord.

## Variables d'environnement (Render)

- `DISCORD_BOT_TOKEN` : Token du bot Discord (permissions requises : `View Channels`, `Read Message History`, `Manage Messages`, `Send Messages`).
- `DISCORD_CHANNEL_IDS` : ID(s) des salons Discord séparés par une virgule (ex: `123456789,987654321`). `DISCORD_CHANNEL_ID` fonctionne aussi pour un salon unique.
- `CURRENT_APP_VERSION` *(optionnel)* : version actuelle de l'app (ex: `1.3.7`). Si absent, le bot prend automatiquement la version la plus récente trouvée dans le salon.
- `DISCORD_REPORT_CHANNEL_ID` *(optionnel)* : ID d'un salon dédié aux rapports (sinon posté dans le salon surveillé).
- `PORT` : fourni automatiquement par Render (défaut `3000`).

## Déploiement sur Render

1. **New → Web Service** sur ce dépôt GitHub (`lifeflow-error-bot`).
2. **Start Command** : `node index.js`
3. Ajouter `DISCORD_BOT_TOKEN` et `DISCORD_CHANNEL_IDS` dans **Environment Variables**.
4. Copier l'URL publique Render et la configurer dans l'app LifeFlow :
   `EXPO_PUBLIC_ERROR_BOT_WAKE_URL=https://<votre-service>.onrender.com/wake`
