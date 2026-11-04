// Static, script-free HTML for the human approval step. Every interpolated
// value goes through esc(); the caller sends these with a CSP that forbids
// scripts, frames, and every other subresource.

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function layout(title: string, body: string, refreshUrl?: string): string {
  const refresh = refreshUrl ? `<meta http-equiv="refresh" content="3;url=${esc(refreshUrl)}">` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
<title>${esc(title)}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#222}
code,pre{font:15px ui-monospace,Menlo,monospace}pre{background:#f3f3f3;padding:.75rem 1rem;border-radius:6px;overflow-x:auto}
.code{font:600 28px ui-monospace,Menlo,monospace;letter-spacing:.15em}.muted{color:#666;font-size:14px}</style>
</head><body><h1>${esc(title)}</h1>
${body}
</body></html>
`;
}

export function errorPage(message: string): string {
  return layout(
    "Authorization request refused",
    `<p>${esc(message)}</p><p class="muted">Nothing was sent back to the requesting application. Close this tab and retry from ChatGPT.</p>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<p>${esc(message)}</p>`);
}

export function pendingPage(p: {
  code: string;
  clientName: string | null;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  expiresAt: string;
  statusUrl: string;
}): string {
  const who = p.clientName ? `<strong>${esc(p.clientName)}</strong> (client <code>${esc(p.clientId)}</code>)` : `Client <code>${esc(p.clientId)}</code>`;
  return layout(
    "Approve access on your Mac",
    `<p>${who} is asking for read-only access (<code>${esc(p.scopes.join(" "))}</code>) to your Tern dot bridge.
After approval this browser is sent to <code>${esc(p.redirectUri)}</code>.</p>
<p>Approval code:</p><p class="code">${esc(p.code)}</p>
<p>If you started this from ChatGPT, run this in a terminal on the Mac that runs the bridge:</p>
<pre>tern-dot-bridge oauth approve ${esc(p.code)}</pre>
<p>If you did not start this, refuse it:</p>
<pre>tern-dot-bridge oauth deny ${esc(p.code)}</pre>
<p class="muted">This page checks again every few seconds and continues on its own. The request expires at ${esc(p.expiresAt)}.
If it does not continue, <a href="${esc(p.statusUrl)}">check now</a>.</p>`,
    p.statusUrl,
  );
}
