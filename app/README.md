# FutStat — suivi du futsal scolaire (phase de test)

Node.js + Express, stockage JSON local (`data/db.json`, créé et rempli au premier démarrage).

## Démarrer
```bash
npm install
ADMIN_PASSWORD=mon-mot-de-passe npm start   # http://localhost:3000  — admin : /admin
npm test                                     # valide stats, .ics, migration et l'API (droits, adversaires, import ICS)
```
Docker : `docker compose up -d --build` (changez `ADMIN_PASSWORD` dans `docker-compose.yml`).
Sans `ADMIN_PASSWORD`, le mot de passe de test est `futstat-test`. Pour repartir des données de test, supprimez `data/db.json`.

## Variables d'environnement
| Variable | Rôle |
|---|---|
| `ADMIN_PASSWORD` | mot de passe de l'administrateur principal (identifiant `admin`) |
| `PORT` | port HTTP (3000) |
| `DATA_FILE` | base JSON (`data/db.json`) ; les images vont dans `uploads/` à côté |
| `APP_TZ` | fuseau pour convertir les heures UTC d'un .ics importé (`America/Toronto`) |
| `ICS_SYNC_HOURS` | fréquence de resynchronisation des calendriers mémorisés (6 ; 0 = désactivé) |
| `SOURCE_URL` | lien « Code source » affiché dans le pied de page (facultatif) |
| `CONTACT_EMAIL` | courriel de contact affiché dans le pied de page (facultatif) |
| `ADMIN_EMAIL` | courriel de l'administrateur principal (peut aussi servir à se connecter ; facultatif) |
| `ALLOW_PRIVATE_ICS` | `1` pour autoriser un lien de calendrier vers une adresse du réseau local |
| `AUTO_LIVE_MINUTES` | un match « à venir » passe en direct à son heure de début, pendant cette fenêtre en minutes (90 ; 0 = désactivé) |
| `PUBLIC_URL` | adresse publique de FutStat (ex. `https://futstat.exemple.org`), sert à bâtir l'adresse de retour OIDC |
| `OIDC_ISSUER` | URL du domaine d'identité (Oracle : `https://idcs-xxxx.identity.oraclecloud.com`) |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | identifiants de l'application confidentielle créée chez le fournisseur |
| `OIDC_REDIRECT_URI` | facultatif : remplace `PUBLIC_URL` + `/api/auth/oidc/callback` |
| `OIDC_SCOPES` / `OIDC_LABEL` | facultatifs : `openid profile email` / texte du bouton (« Oracle ») |
| `OIDC_AUTH_METHOD` | `post` pour envoyer le secret dans le corps de la requête au lieu de l'en-tête Basic (défaut) |

## Navigation
`#/` Écoles → `#/ecole/:id` Équipes → `#/equipe/:id` Stats card, joueurs, matchs, `.ics`.

## API
Publique : `GET /api/schools`, `/api/schools/:id`, `/api/opponents`, `/api/venues`, `/api/teams/:id`, `/api/teams/:id/calendar.ics`, `POST /api/games/:id/score` (`{status: "live"|"final", scoreFor, scoreAgainst}` — toujours publié « non vérifié » ; refusé si le score final est déjà vérifié ; 20 requêtes/min par IP).
Admin (`Authorization: Bearer <jeton>` obtenu via `POST /api/admin/login`) : `GET /api/admin/overview`, CRUD `/api/admin/{schools,teams,players,games,venues,opponents}`, `POST /api/admin/games/:id/verify`, `POST /api/admin/recalculate`.

## Nouveautés
- **Temps réel** : flux SSE `/api/stream` ; les pages publique et admin se rafraîchissent dès qu'un score change.
- **Logos et photos** : école (logo), équipe (logo + photo) ; images PNG/JPEG/WebP redimensionnées dans le navigateur, stockées dans `uploads/`.
- **Feuille de match** : composition, buts/cartons/notes, saisie réservée aux admins ; champ « Tournoi » sur les matchs.
- **Calendrier ICS importé** (TeamLinkt ou autre) : fichier .ics ou lien (https/webcal), lien mémorisable et resynchronisé automatiquement ; les matchs importés restent « à venir » jusqu'à la saisie d'un score ; un match annulé ou disparu du calendrier est retiré tant qu'il n'a pas de score.
- **Administrateurs** : l'identifiant `admin` (mot de passe `ADMIN_PASSWORD`) est le compte principal ; il crée des comptes **généraux** ou **limités à certaines équipes**. Un admin d'équipe peut créer des admins pour ses propres équipes seulement.

## Application PWA (téléphones)
Installable depuis le navigateur (bouton « Installer l'app » sur Android/Chrome ; sur iPhone : Partager puis « Sur l'écran d'accueil »). Écran fixe : pas de zoom au double-clic ni au pincement. Les pages et les dernières données consultées restent disponibles hors ligne. La PWA exige HTTPS (ou `localhost`) ; derrière un proxy inverse, activez HTTPS. Pour forcer une mise à jour des fichiers en cache, changez `V` dans `public/sw.js`.

## Données : sauvegarde et import d'une ancienne base
Admin → onglet **Données** (administrateurs généraux).
- **Exporter** : fichier `.json` (avec ou sans images) réutilisable sur une autre installation.
- **Importer** : accepte une sauvegarde ou un ancien `db.json` de **toute version** (v1 → v5). Le fichier est analysé d'abord (version détectée, quantités, avertissements), puis importé en mode **Remplacer** (la base actuelle est copiée dans `data/backups/`, les 20 dernières sont conservées) ou **Fusionner** (ajoute sans doublons : écoles, équipes, joueurs, lieux et matchs déjà présents sont reconnus).
- Au démarrage, un `data/db.json` d'une ancienne version est migré automatiquement après copie de sécurité.

## Courriels des administrateurs
Chaque compte admin peut avoir un courriel (visible seulement dans l'administration) ; l'identifiant **ou** le courriel permet de se connecter. `ADMIN_EMAIL` fait de même pour le compte principal.

## Lieux (banque d'adresses)
Admin → onglet **Lieux** : écoles, salles de sport, arénas, centres, avec adresse complète (nom, rue et ville requis). Les matchs peuvent être rattachés à un lieu : adresse et liens d'itinéraire sur la page publique, adresse complète dans le `.ics`. Dans le formulaire d'un match, l'option « ＋ Ajouter un nouveau lieu… » crée le lieu puis revient au match. Chaque match affiche le bouton **Aller au lieu de la partie**, qui ouvre l'app de cartes du téléphone (Plans sur iPhone, carte par défaut sur Android, Google Maps sur ordinateur). Page publique : `#/lieux` (recherche et filtres). À l'import d'un calendrier ICS, un lieu dont le nom est identique est rattaché automatiquement.

## Adversaires (banque universelle)
Admin → onglet **Adversaires** : liste unique partagée par toutes les équipes. Dans le formulaire d'un match, l'adversaire se choisit dans la banque (« ＋ Ajouter un nouvel adversaire… » en crée un sans quitter le match). Un nom déjà présent (accents et casse ignorés) est réutilisé au lieu d'être dupliqué.
- **Tout administrateur** (général ou d'équipe) peut ajouter un adversaire et l'utiliser ; l'API accepte aussi un nom en texte libre, ajouté alors à la banque.
- **Modifier ou supprimer** un adversaire est réservé aux administrateurs généraux, car cela touche les matchs de toutes les équipes (renommer met à jour les matchs liés ; supprimer garde le nom sur les matchs).
- Les bases des versions précédentes sont migrées : la banque est créée à partir des adversaires déjà saisis.

## Droits des administrateurs d'équipe
Un admin limité à certaines équipes crée, modifie et supprime les **matchs de ses équipes** (jamais ceux des autres), avec accès à la banque de lieux et à la banque d'adversaires, peut saisir les feuilles de match, brancher un calendrier ICS sur ses équipes et créer des admins pour ses propres équipes.

## Création automatique des matchs (ICS)
Dès qu'un lien de calendrier (TeamLinkt ou autre) est enregistré sur une équipe, il est synchronisé immédiatement : les matchs sont créés, puis mis à jour toutes les `ICS_SYNC_HOURS` heures (premier passage 20 s après le démarrage). L'adversaire de chaque événement est ajouté automatiquement à la banque ; le lieu est rattaché à la banque de lieux si son nom correspond (nom identique, ou nom d'un lieu contenu dans l'adresse du calendrier).

## Match en direct automatique
À l'heure de début d'un match « à venir », FutStat le passe de lui-même en **En cours (en direct)** avec un score de départ 0 – 0 (non vérifié), puis les scores se saisissent comme d'habitude (public ou admin). Les heures sont lues dans le fuseau `APP_TZ`. Le passage ne vaut que pendant `AUTO_LIVE_MINUTES` après l'heure de début : un vieux match importé d'un calendrier ne passe jamais en direct. Si un admin remet lui-même un match en « à venir », il ne repasse plus en direct tout seul (jusqu'à un changement de date ou d'heure). Ces matchs n'encombrent pas l'onglet « À vérifier » tant qu'aucun score n'a été soumis.

## Connexion avec Oracle (OIDC) et approbation des comptes
Le bouton **Se connecter avec Oracle** apparaît sur `/admin` dès que `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` et `PUBLIC_URL` sont définis. Le compte `admin` avec mot de passe reste disponible pour l'administration de départ.
- **Première connexion** : la personne n'entre pas. Une demande d'accès est créée et elle voit : « Votre demande d'accès a bien été reçue. Un administrateur doit l'accepter… ». Tant que la demande n'est pas acceptée, aucune connexion admin n'est possible.
- **Demande refusée** : à chaque tentative, elle voit : « Les autorisations ne sont pas bonnes : votre demande d'accès a été refusée par un administrateur. »
- **Admin → onglet « Demandes d'accès »** : Accepter (choix de la portée : toutes les équipes, ou certaines équipes), Refuser, Supprimer (la personne pourra refaire une demande). Un administrateur d'équipe ne peut donner accès qu'à ses propres équipes ; un refus peut être revu et accepté plus tard.
- Un compte accepté apparaît dans « Administrateurs » avec la mention « Connexion SSO » ; il n'a pas de mot de passe. Supprimer ce compte révoque l'accès (une nouvelle demande sera alors nécessaire).
- Sécurité : flux « code d'autorisation » avec PKCE, `state` lié au navigateur par un cookie, `nonce`, vérification de la signature (RS256), de l'émetteur, de l'audience et de l'expiration du jeton. Le jeton de session n'est jamais placé dans l'adresse : la page admin échange un code à usage unique (60 s).

**Configuration chez Oracle Cloud (offre gratuite, Identity Domains)** — les libellés de la console peuvent varier :
1. Dans le domaine d'identité : *Integrated applications* → *Add application* → *Confidential application*.
2. *Allowed grant types* : **Authorization code**. *Redirect URL* : `https://votre-adresse/api/auth/oidc/callback` (exactement `PUBLIC_URL` + ce chemin).
3. Activer l'application, puis copier son *Client ID* et son *Client secret*.
4. `OIDC_ISSUER` = *Domain URL* du domaine (sans chemin ni port). L'émetteur inscrit dans les jetons Oracle (`https://identity.oraclecloud.com/`) diffère de cette URL : FutStat le lit dans la configuration de découverte, rien à régler.
5. Pour que la signature des jetons soit vérifiée, activer dans les paramètres du domaine l'accès public au certificat de signature (*Access signing certificate*). Sinon FutStat l'indique dans ses journaux et se fie au jeton reçu directement du fournisseur en HTTPS, ce que la norme OIDC permet.
La connexion exige HTTPS en production (le cookie de session OIDC est alors marqué `Secure`).

## Règles métier
Les tableaux de bord d'équipe affichent MJ, V, N, D, BP et BC (plus de points) ; seuls les matchs « Score final » comptent, les matchs en direct sont exclus. Un score saisi ou modifié par l'admin est « Vérifié » par défaut.
