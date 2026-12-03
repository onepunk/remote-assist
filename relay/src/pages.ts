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
    `<h1>What the relay sees and keeps</h1>
<p><strong>It cannot read a session.</strong> Commands, output and files are encrypted between the two machines with a key made from the code&#39;s words, which are never sent here. Only the number at the front of a code comes here, to find the session.</p>
<p><strong>It sees</strong> that a session exists, when each side connects and leaves, how much encrypted data passes, and each side&#39;s IP address (used to limit how fast one address can create or join sessions).</p>
<p><strong>It keeps</strong>, while a session runs, a hash of the sharing machine&#39;s access token, its protocol version, the session&#39;s number and whether a helper has joined. When the session ends these are deleted; a marker that the session was used stays for 24 hours. A session lasts at most 2 hours 10 minutes.</p>
<p><strong>It does not keep</strong> logs of sessions or addresses, and has no accounts, cookies or analytics. The relay runs on Cloudflare, which handles the network traffic under its own privacy policy.</p>
<p>The record of what was done in a session is the log on the machine that was helped, and nowhere else. To depend on no one&#39;s server, <a href="${SOURCE}#run-your-own-relay">run your own relay</a>.</p>`,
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
