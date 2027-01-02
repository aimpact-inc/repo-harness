# Repo Harness design tokens

[`tokens.json`](tokens.json) owns the shared palette, type roles and radii. It
is the byte-exact copy of the historical
[design-system artifact](https://claude.ai/artifact/JyoYEw29VBRwmBRnnKf3TT)
at version `1793028749-cefd` (SHA-256
`b6fb4735e554b44907e18876304e6812cd818bf4b54b6580f830800eb79b4de8`,
read 2026-10-27). Kumo names remain token identifiers, not a web runtime dependency.

The current native Desktop implementation is governed by
[Desktop design](../../../../desktop/DESIGN.md) and its
[component contract](../../../../desktop/app/ui/README.md).
The NSH theme maps shared tokens to its semantic roles. Brand SVGs live in
[desktop/assets/logos/](../../../../desktop/assets/logos/).
The Kumo web-console component and layout instructions are retired; read
their earlier versions in Git history only. The separate website owns its
own implementation, not this repository.
