import type { StartupFailure } from './startup.js';

const escape = (text: string) => text.replace(/[&<>"']/gu, char => `&#${char.charCodeAt(0)};`);

/** A static shell-owned page: no script, no network, no Operator content. */
export function errorPageUrl(failure: StartupFailure): string {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Repo Harness: ${escape(failure.code)}</title>
<style>
  body { font: 14px/1.5 -apple-system, system-ui, sans-serif; margin: 48px; color: #1f2328; }
  code, pre { font: 13px/1.45 ui-monospace, Menlo, monospace; }
  pre { background: #f6f8fa; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } pre { background: #161b22; } }
</style></head>
<body>
<h1>Repo Harness cannot open the Operator console</h1>
<p>Error code: <code data-error-code>${escape(failure.code)}</code></p>
<p data-next-action>${escape(failure.next_action)}</p>
${failure.detail === undefined ? '' : `<pre data-detail>${escape(failure.detail)}</pre>`}
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
