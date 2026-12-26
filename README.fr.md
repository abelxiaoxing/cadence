# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence transforme [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) en workflow d'ingénierie piloté par la conversation : saisissez `/cadence [objectif]`, alignez le résultat une fois, et un owner persistant vérifie et livre le résultat.
Un seul Engineer conserve normalement la même session Pi pour les tests, l'implémentation, la relecture et les corrections ; les tâches indépendantes peuvent tourner en parallèle.
Dans le terminal ou via la WebUI optionnelle.

## Fonctionnement

```mermaid
flowchart TD
    A["/cadence objectif"] --> B["Lire le projet directement / recherche"]
    B --> C["Aligner les choix ouverts (si besoin)"]
    C --> D["Engineer : implémenter, tester, relire et documenter"]
    D --> E["Owner : vérifier les tests et les contrôles du dépôt"]
    E -->|"retours bornés à chaud"| D
    E -->|"validé, worker fermé, candidat inchangé"| I["Livrer le résultat vérifié"]
```

```mermaid
flowchart LR
    T["Terminal Pi"] <-->|"connexion / déconnexion"| O[("Owner persistant")]
    W["WebUI<br/>tableau · branches · intervention"] <-->|"connexion / déconnexion"| O
    O --> X["Workers dans des worktrees"] --> Y["Votre branche"]
    O -.-> K["Connaissances .cadence/"]
```

## Pourquoi Cadence

|                                        |                                                                                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Le travail survit à la fenêtre**     | Les clients se connectent et se déconnectent seulement ; l'owner continue.                                                                                                    |
| **Lecture seule avant la livraison**   | Enquête directe et choix de conception optionnels, puis un accord d'exécution immuable.                                                                                       |
| **Résultats fiables**                  | Les tests déclarés et les contrôles du dépôt s'exécutent sur le candidat exact.                                                                                               |
| **Termine seul**                       | L'Engineer corrige les échecs ; l'owner vérifie le résultat et conserve le travail inachevé.                                                                                  |
| **Plus rapide par conception**         | Les tâches indépendantes s'exécutent côte à côte dans leurs worktrees.                                                                                                        |
| **Plusieurs tâches, un seul dossier**  | Lancez autant de tâches que vous voulez dans le même checkout ; chacune rejoint sa branche d'origine en sauvegardant puis reportant sûrement vos modifications non commitées. |
| **Les connaissances s'accumulent**     | Les agents suivent la table de routage et vérifient les modifications documentaires sur le candidat final.                                                                    |
| **Une WebUI qui montre et pilote**     | Tableau des tâches, révisions, branches, réflexion ; intervenir ou mettre en file en pleine réponse.                                                                          |
| **Un seul historique**                 | Les conversations du navigateur sont les sessions Pi du projet ; reprise des deux côtés.                                                                                      |

> Cadence est un assistant de confiance, **pas un bac à sable** : ses agents utilisent les outils de l'hôte dans le checkout ou worktree approuvé.
> À utiliser sur du code que vous pouvez relire et restaurer.

## Installation

Nécessite Node `>=22.19.0` et Pi connecté à un fournisseur de modèles ; Cadence réutilise la connexion de Pi.

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # WebUI et service de démarrage optionnels
```

`cadence server install` affiche un lien privé (`http://127.0.0.1:17423/?token=…`).
Le jeton donne accès à votre espace de travail : gardez le lien privé.

## Utilisation

### Navigateur

1. Ouvrez une fois le lien affiché (`cadence token-link --reveal` le réaffiche).
2. Choisissez un dossier de travail sur l'écran d'accueil.
   Changez de dossier depuis la zone de message sur ordinateur ou le menu du titre sur mobile.
3. Envoyez `/cadence [objectif]`, répondez aux éventuels choix de conception, puis suivez la carte de workflow en direct et le dock **Subagents**.
   Images par collage ou glisser-déposer ([détails](docs/conversation-mode.md#images-in-the-webui)).

### Terminal

Saisissez `/cadence <objectif>` une fois dans la conversation Pi d'un projet de confiance ; le mode reste actif après l'objectif.
`exit cadence` ou `退出 Cadence` le quitte sans annuler le travail accepté.
`/cadence-history [run-id]` est en lecture seule.
Il n'y a aucune limite de tâches ou de workers à régler : les travaux indépendants avancent côte à côte, et les vérifications shell attendent que la machine puisse les prendre.
Détails : [mode conversation](docs/conversation-mode.md), [historique](docs/history.md).

```sh
cadence project open /absolute/project   # un owner, un port et un historique par projet
```

## Gérer le service

```sh
cadence server status
cadence server restart     # après une mise à jour ou un changement de .env / models.json
cadence server upgrade     # télécharger, installer, redémarrer ; retour arrière si la nouvelle version échoue
cadence server stop
cadence server uninstall   # avant npm uninstall -g
cadence status --verbose   # détails et reprises récentes en lecture seule
```

Un plantage ou une coupure n'exige aucun nettoyage : le démarrage suivant récupère automatiquement.
Si Cadence a besoin de votre autorisation, il demande confirmation dans la même opération.
Voir [gestion du service](docs/service-management.md) et [accès distant](docs/remote-access.md).

## Développement

Pi peut aussi charger un checkout local ou un tarball empaqueté : ajoutez son chemin absolu ou relatif aux `packages` de Pi, ou essayez `pi -e ./cadence`.
Cadence nécessite Pi 1.11.0 ou un hôte 1.x compatible ; les versions épinglées et runtimes testés ne sont pas des promesses de compatibilité universelle.

```sh
bun install
bun run build
bun run verify
```

Guides par domaine : [.cadence/project.md](.cadence/project.md) et [AGENTS.md](AGENTS.md). `verify` est l'unique barrière rapide ; il faut un build Node officiel et un répertoire temporaire privé ([vérification](.cadence/knowledge/verification-and-builds.md)).

## Licence

MIT.
Adaptations, polices et composants tiers inclus conservent leurs licences : [réutilisation et distribution](docs/reuse-and-distribution.md), [mentions tierces](THIRD_PARTY_NOTICES.md).
