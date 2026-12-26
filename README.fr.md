<div align="center">

# repo-harness

### Pilotez les agents depuis le cloud. Exécutez sur votre machine. Relisez la PR.

[![npm version](https://img.shields.io/npm/v/repo-harness.svg)](https://www.npmjs.com/package/repo-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.4.0-black.svg)](https://bun.sh)
[![Hosts](https://img.shields.io/badge/hosts-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](README.md#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

</div>

`repo-harness` (`rh`) relie le développement par agents, piloté depuis le cloud, à votre machine locale. Vous dirigez le travail depuis un fil Claude dans le cloud, souvent depuis un téléphone ou une tablette. La machine locale fournit ce que le cloud n'a pas : vos secrets, vos CLI d'agents connectés (Claude, Codex, Antigravity, Pi) et leur puissance de calcul. L'issue et la PR GitHub portent la tâche entre les deux. `rh` est un CLI avec des hooks et des skills ; chaque changement se termine par une PR avec ses preuves, et l'humain décide seulement s'il accepte le changement.

## Installation

Prérequis : un working tree Git, [Bun](https://bun.sh) ≥ 1.4.0 (installé ou mis à jour par l'installeur) et [`hc`](https://herdr.dev/) (herdr-core). `bash` est requis sur macOS/Linux et Git for Windows sur Windows. Node.js n'est pas nécessaire. Détails dans [README.md](README.md#quick-start).

```bash
# 1. Install the CLI and user-level hook adapters
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

Vous avez déjà Bun ? Lancez `bunx -p repo-harness@latest rh install`.

Exécutez `rh update --report-language follow` pour installer `global-working-rules` et `harness-workflow` dans les fichiers utilisateur des hôtes sélectionnés. Le second bloc s’applique uniquement aux dépôts qui contiennent `.ai/harness/policy.json`. Les règles du dépôt priment. Gardez vos instructions hors des marqueurs. Vérifiez chaque hôte avec `rh setup check`.

`rh init` laisse intacts `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` et `package.json` à la racine du dépôt. Après la mise à jour des hôtes, vérifiez le résultat de `rh upgrade` puis lancez `rh upgrade --apply`. La commande supprime les copies ou sections publiées uniquement si chaque hôte enregistré contient les deux blocs complets et si les fichiers correspondent à HEAD et à l’index Git.

## Premières commandes

À la racine du dépôt cible, prévisualisez puis appliquez :

```bash
# 2. From the root of the repository you want to adopt: preview, then apply
rh init --dry-run   # reports every file it would write; writes nothing
rh init
```

L'initialisation affiche `=== Migration Report ===` et `--- External Tooling ---`. Aucun script auxiliaire n'est copié dans le dépôt : appelez `rh run <helper>`.

## Documentation

Cette page est un résumé. La documentation complète — fonctionnement, principes de conception, commandes, console opérateur, skills et hôtes pris en charge — se trouve dans [README.md](README.md).

- Installation détaillée, mise à jour, désinstallation, hooks, MCP et guide mainteneur : [guide d'utilisation](docs/usage.md)
- Historique des versions : [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## Licence

MIT — voir [`LICENSE`](LICENSE).
