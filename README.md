# YouTube Subscription Tracker — Turbonix Entertainment

_Projet personnel, non affilié à YouTube ni à Google._

Les nouvelles vidéos de tes chaînes YouTube préférées, rangées comme tu veux.

- **Nouveautés** : les vidéos qui viennent de sortir, filtrables par catégorie ou favoris
- **À voir** : bouton ＋ pour garder une vidéo dans ta liste « à regarder plus tard » du site
- **Notifications push**, même site fermé (via un Cloudflare Worker)

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | le site |
| `sw.js` | reçoit les notifications |
| `manifest.json`, `icon-*.png` | pour installer le site sur l'écran d'accueil |
| `worker.js` | à coller dans Cloudflare Workers (pas utilisé par GitHub Pages) |

## Installer le worker Cloudflare

1. dash.cloudflare.com → Workers et Pages → Créer → Hello World → Déployer
2. Modifier le code → coller `worker.js` → Déployer
3. Paramètres → Liaisons → Espace de noms KV, nom de variable **MONFIL**
4. Paramètres → Déclencheurs → Cron `* * * * *`
5. Copier l'adresse du worker dans les Réglages du site
