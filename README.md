# YouTube Subscription Tracker — Turbonix Entertainment

_Projet personnel, non affilié à YouTube ni à Google._

Les nouvelles vidéos de tes chaînes YouTube préférées, rangées comme tu veux.

- **Nouveautés** : les vidéos qui viennent de sortir, filtrables par catégorie ou favoris
- **Pages de chaînes** : bannière, abonnés, toutes les vidéos, tri par date ou popularité
- **Notifications push**, même site fermé (via un Cloudflare Worker)

## Compatibilité site ↔ worker

| Site | Worker minimum | Ce qui change |
|---|---|---|
| 26 déc. 2026 et après | **v12** | Clé Google retirée de la synchro, révision et fusion des modifications entre appareils, révocation du code, file d'attente des notifications, filtres « non vérifiés » |
| 24 déc. 2026 | v11 | Moins de demandes à YouTube |
| 23 déc. 2026 | v10 | Notifications instantanées (WebSub) |

**Ordre de mise à jour :** recolle d'abord `worker.js` dans Cloudflare (Edit code → Deploy), puis rouvre le site.
Le site refuse un worker plus ancien que le minimum et l'explique dans Réglages et dans le diagnostic.

**Migrations faites automatiquement :**
- la clé Google est retirée des copies de synchro (sur l'appareil, et dans le worker à la première lecture du code) ; elle reste dans les réglages de chaque appareil ;
- les anciens comptes de synchro sans numéro de révision sont acceptés (révision 0) ;
- les anciennes sauvegardes (.json) s'importent toujours : seuls les champs connus sont repris, jamais la clé, le worker ni la synchro.

**Règle de fusion entre appareils :** pour chaque chaîne, catégorie et filtre, la modification la plus récente par rapport à la dernière version commune gagne ; une suppression de chaîne gagne sur une modification de son filtre.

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
