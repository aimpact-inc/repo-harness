# Retired Claude Plugin Reference

This file is kept only to document the retired compatibility boundary.

`repo-harness` no longer installs or recommends the old Claude plugin bundle as
part of first-run setup. The active host setup path is:

```bash
npx -y -p repo-harness@latest rh install
```

That command installs the global CLI, Desktop (when selected), user-level hook
adapters, and packaged skills. It does not install Waza, CodeGraph, or MCP
servers.

Existing repositories adopt or refresh repository configuration with:

```bash
npx -y -p repo-harness@latest rh init
```

The legacy Claude marketplace plugin bundle and `repo-harness-scaffold` helper
are retired.
