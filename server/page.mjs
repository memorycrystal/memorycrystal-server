// The only web page this server has: is it up, and how do I connect. It shows no memories and no secrets.
const STYLE = `*{box-sizing:border-box;border-radius:0}
body{margin:0;background:#0D1820;color:#E8F0F8;font:16px/1.6 system-ui,sans-serif}
main{max-width:720px;margin:0 auto;padding:64px 20px}
h1{font-size:28px;margin:0 0 8px}h2{font-size:17px;margin:0 0 8px}
p{margin:0 0 12px;color:#7A9AB5}
section{background:#111C28;border:1px solid rgba(124,178,219,.12);padding:20px;margin-top:20px}
pre{background:#1A3042;border:1px solid rgba(124,178,219,.2);padding:12px;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
code{font:14px/1.5 ui-monospace,monospace;color:#E8F0F8}a{color:#4CC1E9}`;

const EXTRACTION = {
  off: "Off. Set <code>OPENROUTER_API_KEY</code> to have the server write memories from saved conversations. Their text is then sent to OpenRouter.",
  on: "On. Saved conversations are sent to OpenRouter, which writes memories from them.",
  failing: "Failing. Saving, recall and search still work.",
};
const escape = (text) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function renderPage({ ready, publicOrigin, extraction = { state: "off", note: null } }) {
  const origin = publicOrigin ?? "https://YOUR-DOMAIN"; // validated in config.mjs, never the request's Host
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${ready ? "" : '<meta http-equiv="refresh" content="5">'}<title>Memory Crystal</title><style>${STYLE}</style></head>
<body><main>
<h1>Memory Crystal ${ready ? "is running" : "is starting"}</h1>
<p>${ready ? "Your private memory server is ready." : "The first start takes a few minutes. This page refreshes by itself."}</p>
<section><h2>1. Find your key</h2><p>Open this service in your hosting dashboard and copy the variable <code>MEMORY_CRYSTAL_API_KEY</code>. Treat it like a password: it can read and change every memory here.</p></section>
<section><h2>2. Connect your AI app</h2><p>Add a remote MCP server (streamable HTTP) with this address and header.</p>
<pre><code>${origin}/mcp
Authorization: Bearer YOUR_KEY</code></pre></section>
<section><h2>Claude Code</h2><pre><code>printf 'Key: '; read -rs k; echo
claude mcp add --transport http memory-crystal ${origin}/mcp --header "Authorization: Bearer $k"</code></pre>
<p>The first line asks for the key without showing it, so it stays out of your shell history (bash and zsh). In PowerShell 7 on Windows, use <code>$k = Read-Host -MaskInput Key</code> instead.</p></section>
<section><h2>Automatic memories</h2><p>${EXTRACTION[extraction.state]}${extraction.note ? ` Reason: ${escape(extraction.note)}.` : ""}</p></section>
</main></body></html>
`;
}
