<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Logo carotte de Repo Harness" width="96">

# Repo Harness

### Le harness qui grandit

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#démarrage-rapide)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#agents-pris-en-charge)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Pourquoi il s’améliore à chaque usage](#pourquoi-il-saméliore-à-chaque-usage) · [Démarrage rapide](#démarrage-rapide) · [Où le trouver dans l’application](#où-le-trouver-dans-lapplication) · [Le parcours d’un changement](#le-parcours-dun-changement) · [Agents pris en charge](#agents-pris-en-charge)

</div>

---

https://github.com/user-attachments/assets/f716e94f-1e7c-4121-aab7-a9eb7716900c

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.fr.svg" alt="D’une idée brute au produit dont vos utilisateurs ont besoin : sous terre, un gribouillis devient un croquis, puis une grande carotte que les utilisateurs aiment" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.fr.svg" alt="Apportez juste l’idée. Pas de cahier des charges, les agents vous comprennent : une graine est plantée et les six agents imaginent la même carotte" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.fr.svg" alt="Vos utilisateurs vous guident. Rapportez leurs avis, et le produit pousse dans ce sens : les feuilles se tournent vers les utilisateurs, debout dans le soleil" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.fr.svg" alt="Les agents font les essais. Vous regardez une image, ils lisent le million de tokens : sous terre, six agents coupent les racines qui ne mènent nulle part" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.fr.svg" alt="Meilleur à chaque usage. Racines profondes, belle plante : à chaque retour, la racine descend et le feuillage s’étoffe" width="100%">

## Pourquoi il s’améliore à chaque usage

- **Dites-le une seule fois.** Ce que vous voulez et ce que vous corrigez reste sur le tableau blanc. Les agents le lisent avant de commencer.
- **Ne payez pas deux fois la même impasse.** Les idées solides restent dans l’arbre des fonctionnalités. Celles qui sont abandonnées gardent leur raison.
- **Comprenez le projet sans lire le code.** La carte d’architecture montre le code tel qu’il est, à vous comme aux agents.
- **Commencez sans tout configurer.** Une commande installe l’application et la relie aux agents que vous utilisez déjà.
- **Ne décidez que de l’important.** La direction, le merge et la release vous reviennent, avec les options et les preuves déjà prêtes.
- **En cours : Night Shift.** Le travail convenu avance pendant que vous vous reposez.

## Démarrage rapide

### 1. Installer l’application

Il vous faut Git et au moins un [agent pris en charge](#agents-pris-en-charge), installé et connecté.

```bash
# macOS et Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell). Installez d’abord Git for Windows.
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

L’installateur vérifie le téléchargement, installe l’application et la relie à vos agents. Il ajoute aussi la commande `rh` et, s’il manque, le service de terminaux de [Herdr](https://herdr.dev/) dans lequel tournent les agents. S’il affiche une consigne pour le `PATH`, suivez-la. Codex n’exécute les nouveaux hooks qu’après votre accord avec `/hooks`.

> Sur macOS, utilisez cette commande et non un téléchargement depuis le navigateur. L’application n’est pas encore notariée par Apple, et macOS bloque la version téléchargée par le navigateur.

### 2. Ouvrir votre premier projet

L’application est en anglais et en chinois. Les boutons ci-dessous portent leur nom anglais.

1. Ouvrez **Repo Harness**. Choisissez **Open repository** pour un projet existant, ou **New project** pour un nouveau projet Git local. Si la configuration vous est proposée, cliquez sur **Set up and open**. Votre code ne change pas ; aucun dépôt distant ni environnement technique n’est créé.
2. Choisissez le PM de ce projet parmi les runtimes et modèles disponibles. Les autres projets peuvent hériter de ce choix ou avoir le leur.
3. Choisissez qui écrit et qui relit le code, ou cliquez sur **Keep the current team**. Cette étape ne démarre aucun agent.
4. Dites ce que vous voulez. Pour démarrer facilement, cliquez sur **Draft the first message**. Lisez le message préparé, modifiez-le si besoin, puis envoyez-le.

Le PM lit le projet, vous dit ce qui existe déjà et ne demande que les décisions dont il a besoin.

Vous pouvez commencer avec votre seul ordinateur. Le tableau blanc, les issues et les pull requests demandent un dépôt GitHub. Le moment venu, connectez-vous à GitHub dans **Tools**.

### Mettre à jour ou supprimer

Pour mettre à jour, relancez l’installateur : l’application ne se met pas à jour seule. Pour retirer ce que Repo Harness a ajouté à vos agents, vérifiez avec `rh uninstall --dry-run`, puis lancez `rh uninstall`. Une installation antérieure à 0.46.0 est refaite et non mise à niveau. Les fichiers de vos projets restent. Détails dans le [guide d’utilisation](docs/usage.md#update-and-remove) (en anglais).

## Où le trouver dans l’application

| Vous voulez | Ouvrez |
| --- | --- |
| Voir l’objectif et les décisions, et les corriger en une phrase | **Whiteboard** |
| Voir ce que le produit fait pour ses utilisateurs et où en est chaque fonctionnalité | **Whiteboard**, puis **feature tree** |
| Savoir ce qui vous attend et revoir la journée de tous vos projets | **Home** |
| Parler au PM d’un projet et suivre ses agents | Le projet dans la barre latérale |
| Voir où en est le travail | **Progress** |
| Voir comment le code est construit et ce qu’un changement touche | **Architecture** |
| Lire ce qui a été décidé | **Docs** |
| Choisir agents et modèles, voir le quota restant, réparer la configuration | **Environment** et **Tools** |

Passez de **Bot** à **Code** pour travailler dans les terminaux de vos agents. Ce que l’application ne peut pas lire s’affiche comme inconnu, jamais comme zéro ou terminé.

## Le parcours d’un changement

1. Le PM écrit une issue GitHub avec l’objectif, les limites et ce qui marque la fin du travail.
2. Un agent la prend. Il travaille sur sa propre branche, dans sa propre copie du dépôt, donc plusieurs agents avancent en même temps. Il ouvre une pull request.
3. Quand le risque le demande, un autre agent relit. Celui qui a écrit le code ne le relit jamais.
4. Le PM recommande une suite, et vous faites le merge ou demandez une reprise.

Les releases, les déploiements en production, les mots de passe et les clés restent entre vos mains. Les agents tournent sur votre ordinateur, avec les abonnements que vous avez déjà. Repo Harness n’a pas de service hébergé.

## Agents pris en charge

| Agent | Écrit du code | Relit | Connexion |
| --- | --- | --- | --- |
| **Claude Code** | Oui | Oui | Hooks et skills au niveau utilisateur |
| **Codex** | Oui | Oui | Hooks et skills au niveau utilisateur. Approuvez les hooks avec `/hooks` |
| **Antigravity** | Oui | En secours | Hooks et skills au niveau utilisateur, après `rh install --target antigravity` |
| **Pi** | Oui | Oui | Le paquet Repo Harness pour Pi |

La prise en charge des sièges DeepSeek Harness et Grok est prévue, mais pas encore disponible. Les illustrations montrent aussi des agents prévus.

L’application montre les agents et les modèles trouvés qui peuvent être PM. Chaque agent garde ses autorisations et sa connexion. Repo Harness n’y touche pas.

L’application fonctionne sur macOS (Apple silicon et Intel), Windows (x64) et Linux (x64). Linux arm64 dispose [de la ligne de commande seule](docs/usage.md#install-in-depth).

## En savoir plus

Ces pages sont en anglais.

- Ligne de commande, hooks et sessions cloud : [README.md](README.md#under-the-app)
- Installation détaillée et commandes : [guide d’utilisation](docs/usage.md)
- Contribuer : [Contributing](README.md#contributing)
- Historique des versions : [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## Licence

MIT. Voir [`LICENSE`](LICENSE).
