export function inviteLandingPage(inviteCode: string): Response {
  const safeCode = escapeHtml(inviteCode);
  const musicUrl = new URL("https://music.youtube.com/");
  musicUrl.searchParams.set("ytm_party", inviteCode);
  const safeMusicUrl = escapeHtml(musicUrl.toString());

  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <title>Join a TogetherTune listening party</title>
    <style>
      :root {
        --bg: #0f0f10;
        --surface: #18181b;
        --surface-raised: #232328;
        --text: #f5f3f0;
        --muted: #a8a29e;
        --border: rgba(255, 255, 255, 0.1);
        --accent: #ff6a35;
        --accent-hover: #ff7e50;
        color: var(--text);
        background: var(--bg);
        font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: light) {
        :root {
          --bg: #f6f4f1;
          --surface: #ffffff;
          --surface-raised: #f0ece7;
          --text: #181512;
          --muted: #6c655f;
          --border: rgba(24, 21, 18, 0.12);
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background:
          radial-gradient(circle at 15% 15%, rgba(255, 106, 53, 0.18), transparent 32%),
          radial-gradient(circle at 85% 85%, rgba(255, 176, 0, 0.12), transparent 30%),
          var(--bg);
      }
      main {
        width: min(100%, 480px);
        border: 1px solid var(--border);
        border-radius: 24px;
        background: var(--surface);
        box-shadow: 0 24px 72px rgba(0, 0, 0, 0.35);
        padding: clamp(24px, 5vw, 40px);
      }
      .eyebrow {
        color: var(--accent);
        font: 700 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.14em;
        text-transform: uppercase;
      }
      h1 {
        margin: 12px 0 10px;
        font-size: clamp(28px, 6vw, 38px);
        line-height: 1.08;
        letter-spacing: -0.03em;
      }
      p { color: var(--muted); line-height: 1.55; margin: 0 0 20px; font-size: 15px; }
      .code {
        margin: 20px 0;
        border: 1px solid var(--border);
        border-radius: 16px;
        background: var(--surface-raised);
        color: var(--text);
        font: 700 clamp(24px, 7vw, 34px)/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.22em;
        padding: 18px;
        text-align: center;
      }
      a.cta {
        display: block;
        border-radius: 999px;
        background: var(--accent);
        color: #ffffff;
        font-weight: 600;
        font-size: 15px;
        padding: 15px 20px;
        text-align: center;
        text-decoration: none;
      }
      a.cta:hover { background: var(--accent-hover); }
      .help {
        display: block;
        margin-top: 16px;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.5;
      }
      .legal {
        display: block;
        margin-top: 20px;
        padding-top: 14px;
        border-top: 1px solid var(--border);
        color: var(--muted);
        font-size: 11px;
        line-height: 1.45;
      }
    </style>
  </head>
  <body>
    <main>
      <div class="eyebrow">TogetherTune for YouTube Music™</div>
      <h1>You have been invited.</h1>
      <p>Open YouTube Music to prepare this listening party in TogetherTune. You will choose your display name and decide when to sync playback.</p>
      <div class="code" aria-label="Party code">${safeCode}</div>
      <a class="cta" href="${safeMusicUrl}">Open YouTube Music</a>
      <small class="help">Don't have TogetherTune installed yet? Install the Chrome extension first, then open YouTube Music and enter code <strong>${safeCode}</strong>.</small>
      <small class="legal">TogetherTune is an independent project and is not affiliated with, endorsed by, or sponsored by Google LLC. YouTube and YouTube Music are trademarks of Google LLC.</small>
    </main>
  </body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

export function expiredInvitePage(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <title>TogetherTune — Party unavailable</title>
    <style>
      :root { color: #f5f3f0; background: #0f0f10; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
      @media (prefers-color-scheme: light) { :root { color: #181512; background: #f6f4f1; } }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
      main { max-width: 440px; padding: 28px; border-radius: 20px; border: 1px solid rgba(128,128,128,0.2); }
      h1 { margin: 0 0 12px; font-size: 24px; }
      p { margin: 0; opacity: 0.78; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>This party is no longer available.</h1>
      <p>Ask the host for a new TogetherTune invite link or create another listening party in the extension.</p>
    </main>
  </body>
</html>`,
    {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
