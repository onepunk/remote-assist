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
<p><a href="${PRIVACY}">What the relay sees and keeps</a> · <a href="/aup">Acceptable use</a> · <a href="${SOURCE}">Source code</a> · <a href="${SOURCE}#run-your-own-relay">Run your own relay</a></p>`,
  );
}

/** Where the privacy page lives. It must stay true to index.ts and session.ts. */
export const PRIVACY = "https://remote-assist.dev/privacy";

/** /privacy moved to the website; old links are sent on. */
export function privacyPage(): Response {
  return new Response(null, { status: 301, headers: { location: PRIVACY, "cache-control": "no-store" } });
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
