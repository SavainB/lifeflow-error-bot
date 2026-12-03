# LifeFlow Discord Error Bot

Bot REST ultra-léger (zéro dépendance, zéro base de données) qui dédoublonne les embeds d'erreurs `LifeFlow ErrorTracking` dans un salon Discord.

## Fonctionnement

- `GET /health` : vérifie que le serveur est actif.
- `GET /wake` : réveille le bot (appelé en *fire-and-forget* par `DiscordWebhookSender.ts`), lit les 100 derniers messages du salon et supprime les doublons en conservant le message le plus ancien.
- Protégé par un verrou anti-spam (cooldown de 10 secondes) pour éviter les rate-limits Discord.

## Variables d'environnement (Render)

- `DISCORD_BOT_TOKEN` : Token du bot Discord (permissions requises : `View Channel`, `Read Message History`, `Manage Messages`).
- `DISCORD_CHANNEL_ID` : ID du salon Discord où arrivent les erreurs.
- `PORT` : fourni automatiquement par Render (défaut `3000`).

## Déploiement sur Render

1. **New → Web Service** sur ce dépôt GitHub.
2. **Root Directory** : `tools/discord-error-bot`
3. **Start Command** : `node index.js`
4. Ajouter `DISCORD_BOT_TOKEN` et `DISCORD_CHANNEL_ID` dans **Environment Variables**.
5. Copier l'URL publique Render et la configurer dans l'app LifeFlow :
   `EXPO_PUBLIC_ERROR_BOT_WAKE_URL=https://<votre-service>.onrender.com/wake`
