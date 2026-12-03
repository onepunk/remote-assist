export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}code,pre{background:#eee;padding:.1em .3em;border-radius:3px}pre{padding:.6em .8em;overflow-x:auto}.copy{user-select:all;word-break:break-all}li{margin:.5em 0}";

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

const SOURCE = "https://github.com/onepunk/remote-assist";

/** The landing page: what this server is, what it can and can't see. */
export function homePage(): Response {
  return page(
    "Remote Assist relay",
    `<h1>Remote Assist relay</h1>
<p>This server connects two people using <a href="${SOURCE}">Remote Assist</a>, the open-source remote support plugin for Claude Code: one who asked for help, and the helper they chose. It is free to use.</p>
<p><strong>The relay cannot read or change a session.</strong> The words of a code never reach it, and everything it carries is encrypted between the two machines.</p>
<p><a href="/privacy">What the relay sees and keeps</a> · <a href="/aup">Acceptable use</a> · <a href="${SOURCE}">Source code</a> · <a href="${SOURCE}#run-your-own-relay">Run your own relay</a></p>`,
  );
}

/** What the relay sees and keeps. Keep it true to index.ts and session.ts. */
export function privacyPage(): Response {
  return page(
    "Privacy",
    `<h1>Privacy on the remote-assist relay</h1>
<p>When you share a computer, the relay uses the number at the start of your code to connect you with your helper. The words stay on your computers. Commands, files and output are encrypted between the two computers, so the relay cannot read them.</p>
<h2>Connection details</h2>
<p>The relay can see when each computer connects or leaves, its IP address and how much data passes between them. It uses IP addresses to limit how often someone can start or join a session. It also counts how many sessions start each hour.</p>
<p>While you’re pairing, the relay links the number in your code to a session ID. The code expires after ten minutes. During a session, the relay keeps a hash of the sharing computer’s access token, its protocol version if supplied, and whether a helper has joined.</p>
<p>Once a helper joins, the relay closes the connection after at most two hours and ten minutes. When the relay detects that either person has disconnected, or the session expires, it deletes its session record. The old session ID can no longer be used.</p>
<h2>Logs and hosting</h2>
<p>The relay application does not keep session transcripts or IP address logs. It has no accounts, cookies or analytics. On the computer receiving help, the plugin records requests in <code>~/.local/state/remote-assist/sessions/</code>. Your helper can see the output returned to their Claude Code session.</p>
<p>Cloudflare’s storage service can keep recovery history for up to 30 days after a change. Cloudflare hosts the public relay and handles its network traffic under the <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare privacy policy</a>. You can also <a href="${SOURCE}#run-your-own-relay">run your own relay</a>.</p>
<p><a href="https://remote-assist.dev">Back to remote-assist</a></p>`,
  );
}

export function aupPage(): Response {
  return page(
    "Acceptable use",
    `<h1>Acceptable use</h1>
<p>This relay carries end-to-end encrypted traffic between a person asking for help and the supporter they chose. The relay cannot read it.</p>
<p><strong>Only allow someone you contacted yourself. Real support companies don&#39;t cold-call you for a code.</strong> If anyone you did not contact first asks you to share a code, hang up.</p>
<p>The person being helped sees every action on their own screen and can end the session at any time. Do not use this service to access a machine without its owner&#39;s knowledge and consent, to scam, or for any unlawful purpose.</p>`,
  );
}
