type OAuthPageFields = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string;
};

function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

export function renderOAuthPage(fields: OAuthPageFields): Response {
  const initial = scriptJson(fields);
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Connect CanaryMCP</title>
  <style>
    :root {
      color-scheme: light;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #172033;
      background: #f4f7fb;
      font-synthesis: none;
      text-rendering: optimizeLegibility;
      -webkit-font-smoothing: antialiased;
      --blue: #2563eb;
      --blue-dark: #1d4ed8;
      --blue-soft: #eff6ff;
      --border: #e2e8f0;
      --muted: #64748b;
    }
    * { box-sizing: border-box; }
    body {
      min-height: 100vh;
      margin: 0;
      padding: 48px 20px;
      display: grid;
      place-items: center;
      background:
        radial-gradient(ellipse at 50% 0%, rgba(219, 234, 254, .7), transparent 44rem),
        #f4f7fb;
    }
    main { width: min(100%, 520px); }
    .brand {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      margin-bottom: 22px;
      color: #334155;
      font-size: 13px;
      font-weight: 750;
      letter-spacing: .12em;
      text-transform: uppercase;
    }
    .brand-mark {
      display: grid;
      width: 30px;
      height: 30px;
      place-items: center;
      border-radius: 10px;
      background: #172033;
      color: white;
    }
    .brand-mark svg { width: 17px; height: 17px; }
    .card {
      padding: 34px;
      border: 1px solid rgba(203, 213, 225, .85);
      border-radius: 22px;
      background: rgba(255, 255, 255, .96);
      box-shadow: 0 24px 70px rgba(15, 23, 42, .09), 0 2px 8px rgba(15, 23, 42, .03);
    }
    h1 { margin: 0; color: #111827; font-size: clamp(25px, 5vw, 30px); letter-spacing: -.04em; line-height: 1.15; }
    .intro { margin: 11px 0 26px; color: var(--muted); font-size: 15px; line-height: 1.6; }
    .progress {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      margin: 0 0 28px;
      padding: 0;
      list-style: none;
    }
    .progress-step { position: relative; display: flex; align-items: center; gap: 8px; min-width: 0; color: #94a3b8; }
    .progress-step:not(:last-child)::after {
      position: absolute;
      z-index: 0;
      top: 15px;
      left: 35px;
      right: 8px;
      height: 2px;
      background: #e2e8f0;
      content: "";
    }
    .progress-step.is-complete:not(:last-child)::after { background: #93c5fd; }
    .step-number {
      position: relative;
      z-index: 1;
      display: grid;
      flex: 0 0 30px;
      width: 30px;
      height: 30px;
      place-items: center;
      border: 1px solid #cbd5e1;
      border-radius: 50%;
      background: #fff;
      color: #64748b;
      font-size: 13px;
      font-weight: 700;
    }
    .step-label { position: relative; z-index: 1; overflow: hidden; background: white; font-size: 11px; font-weight: 650; line-height: 1.25; text-overflow: ellipsis; }
    .progress-step.is-current { color: #1d4ed8; }
    .progress-step.is-current .step-number { border-color: var(--blue); background: var(--blue); color: #fff; box-shadow: 0 0 0 4px #dbeafe; }
    .progress-step.is-complete { color: #2563eb; }
    .progress-step.is-complete .step-number { border-color: #93c5fd; background: var(--blue-soft); color: #1d4ed8; }
    .panel[hidden], .restart[hidden] { display: none !important; }
    .section-heading { margin: 0 0 8px; color: #172033; font-size: 18px; letter-spacing: -.02em; }
    .copy { margin: 0 0 20px; color: #64748b; font-size: 14px; line-height: 1.65; }
    .device-note { display: flex; gap: 10px; margin: 0 0 20px; padding: 12px 13px; border: 1px solid #dbeafe; border-radius: 12px; background: #f5f9ff; color: #475569; font-size: 13px; line-height: 1.5; }
    .device-note svg { flex: 0 0 18px; width: 18px; height: 18px; margin-top: 1px; color: #2563eb; }
    label { display: block; margin-bottom: 8px; color: #334155; font-size: 13px; font-weight: 700; }
    input {
      width: 100%;
      height: 54px;
      padding: 0 16px;
      border: 1px solid #cbd5e1;
      border-radius: 12px;
      outline: none;
      background: #fff;
      color: #111827;
      font: inherit;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: .22em;
      text-transform: uppercase;
      transition: border-color .15s ease, box-shadow .15s ease;
    }
    input::placeholder { color: #a7b3c3; letter-spacing: .2em; }
    input:focus { border-color: var(--blue); box-shadow: 0 0 0 4px rgba(37, 99, 235, .13); }
    button {
      width: 100%;
      min-height: 50px;
      margin-top: 14px;
      padding: 0 18px;
      border: 0;
      border-radius: 12px;
      background: var(--blue);
      color: #fff;
      font: inherit;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
      transition: background .15s ease, transform .15s ease, box-shadow .15s ease;
    }
    button:hover:not(:disabled) { transform: translateY(-1px); background: var(--blue-dark); box-shadow: 0 7px 16px rgba(37, 99, 235, .2); }
    button:focus-visible { outline: 3px solid #93c5fd; outline-offset: 3px; }
    button:disabled { cursor: wait; opacity: .7; }
    .code-wrap { margin: 22px 0 18px; padding: 20px 16px; border: 1px solid #dbeafe; border-radius: 16px; background: linear-gradient(180deg, #f8fbff, #eff6ff); text-align: center; }
    .code-caption { margin: 0 0 8px; color: #64748b; font-size: 11px; font-weight: 750; letter-spacing: .12em; text-transform: uppercase; }
    #verificationCode { color: #1d4ed8; font-size: clamp(34px, 9vw, 42px); font-variant-numeric: tabular-nums; font-weight: 800; letter-spacing: .24em; line-height: 1.15; }
    .expiry { margin: 10px 0 0; color: #64748b; font-size: 12px; line-height: 1.5; }
    .status-row { display: flex; align-items: flex-start; gap: 10px; min-height: 28px; margin-top: 20px; color: #475569; font-size: 13px; line-height: 1.5; }
    .status-dot { flex: 0 0 8px; width: 8px; height: 8px; margin-top: 5px; border-radius: 50%; background: #60a5fa; box-shadow: 0 0 0 4px #eff6ff; }
    #status { margin: 0; }
    .status-row.is-error { color: #b42318; }
    .status-row.is-error .status-dot { background: #dc2626; box-shadow: 0 0 0 4px #fef2f2; }
    .footer { margin: 19px 4px 0; color: #64748b; font-size: 12px; line-height: 1.6; text-align: center; }
    @media (max-width: 520px) {
      body { padding: 24px 14px; }
      .card { padding: 26px 21px; border-radius: 18px; }
      .progress-step { gap: 6px; }
      .step-label { font-size: 10px; }
      .progress-step:not(:last-child)::after { left: 32px; right: 4px; }
    }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; transition: none !important; } }
  </style>
</head>
<body>
  <main>
    <div class="brand" aria-label="CanaryMCP secure connection">
      <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M6 14.5c0-5 4.2-8.3 12-9-.7 7.8-4 12-9 12A3 3 0 0 1 6 14.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M5 20c2.5-4.5 6-7.5 11-10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>
      <span>CanaryMCP</span>
    </div>
    <section class="card" aria-labelledby="page-title">
      <h1 id="page-title">Connect CanaryMCP</h1>
      <p class="intro">Link the MCP client to your phone in three quick steps. Your Android app stays in control of approval.</p>
      <ol class="progress" aria-label="Connection progress">
        <li class="progress-step is-current" aria-current="step"><span class="step-number">1</span><span class="step-label">Enter Device ID</span></li>
        <li class="progress-step is-upcoming"><span class="step-number">2</span><span class="step-label">Confirm on Android</span></li>
        <li class="progress-step is-upcoming"><span class="step-number">3</span><span class="step-label">Authorization complete</span></li>
      </ol>
      <section class="panel" id="entry">
        <h2 class="section-heading">Choose your phone</h2>
        <p class="copy">Enter the six-character Base32 DeviceID shown in your CanaryMCP Android app.</p>
        <div class="device-note"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3 5 6v5c0 4.8 2.9 8.4 7 10 4.1-1.6 7-5.2 7-10V6l-7-3Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg><span>This ID identifies your phone; it is not a password. It uses letters A–Z and digits 2–7.</span></div>
        <form id="deviceForm" novalidate>
          <label for="deviceId">Six-character Device ID</label>
          <input id="deviceId" name="deviceId" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" pattern="[A-Za-z2-7]{6}" placeholder="ABC234" aria-describedby="deviceHint">
          <span id="deviceHint" hidden>Enter six Base32 characters.</span>
          <button id="start" type="submit">Continue</button>
        </form>
      </section>
      <section class="panel" id="approval" hidden aria-labelledby="approval-title">
        <h2 class="section-heading" id="approval-title">Confirm on your phone</h2>
        <p class="copy">Open the pending-request inbox in your CanaryMCP Android app. Check the request source and confirm that this code matches.</p>
        <div class="code-wrap">
          <p class="code-caption">One-time verification code</p>
          <div id="verificationCode" role="status" aria-label="Six-digit one-time verification code"></div>
          <p class="expiry">After checking the source and code, explicitly approve or reject this request in the Android app. This code expires in 10 minutes and can be used once.</p>
        </div>
        <p class="copy">After approval, the requesting MCP client can use CanaryMCP tools for this phone, subject to the permissions enabled in Android.</p>
        <button id="restart" class="restart" type="button" hidden>Try again</button>
      </section>
      <div class="status-row" id="statusRow"><span class="status-dot" aria-hidden="true"></span><p id="status" role="status" aria-live="polite">Start by entering the Device ID shown in your app.</p></div>
    </section>
    <p class="footer">The request is not authorized until you approve it in the CanaryMCP Android app.</p>
  </main>
  <script>
    const fields=${initial};
    const statusEl = document.getElementById('status');
    const statusRow = document.getElementById('statusRow');
    const startBtn = document.getElementById('start');
    const form = document.getElementById('deviceForm');
    const deviceInput = document.getElementById('deviceId');
    const entry = document.getElementById('entry');
    const approval = document.getElementById('approval');
    const codeEl = document.getElementById('verificationCode');
    const restartBtn = document.getElementById('restart');
    const progressSteps = [...document.querySelectorAll('.progress-step')];
    let sessionId = '';
    let interval = 5;
    let flowVersion = 0;
    function show(message, error = false) {
      statusEl.textContent = message;
      statusRow.classList.toggle('is-error', error);
    }
    function setStep(activeStep) {
      progressSteps.forEach((step, index) => {
        const number = index + 1;
        step.classList.toggle('is-complete', number < activeStep);
        step.classList.toggle('is-current', number === activeStep);
        step.classList.toggle('is-upcoming', number > activeStep);
        if (number === activeStep) step.setAttribute('aria-current', 'step');
        else step.removeAttribute('aria-current');
      });
    }
    function fail(message) {
      show(message, true);
      if (restartBtn) restartBtn.hidden = false;
    }
    function startOver() {
      flowVersion += 1;
      sessionId = '';
      deviceInput.value = '';
      entry.hidden = false;
      approval.hidden = true;
      startBtn.disabled = false;
      if (restartBtn) restartBtn.hidden = true;
      setStep(1);
      show('Start by entering the Device ID shown in your app.');
      deviceInput.focus();
    }
    deviceInput.addEventListener('input', () => {
      deviceInput.value = deviceInput.value.toUpperCase().replace(/[^A-Z2-7]/g, '').slice(0, 6);
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const deviceId = deviceInput.value.trim().toUpperCase();
      if (!/^[A-Z2-7]{6}$/.test(deviceId)) {
        show('Enter exactly six Base32 characters (A–Z, 2–7).', true);
        deviceInput.focus();
        return;
      }
      const version = ++flowVersion;
      startBtn.disabled = true;
      show('Checking Device ID and starting secure authorization…');
      try {
        const response = await fetch(location.pathname, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...fields, deviceId }),
        });
        const result = await response.json();
        if (version !== flowVersion) return;
        if (!response.ok) {
          const errors = {
            device_id_not_allowed: 'This Device ID is not on this Worker’s allowlist.',
            device_id_not_found: 'Device ID not found. Check the six characters shown in your CanaryMCP app.',
            rate_limited: 'Too many attempts. Wait a little while, then try again.',
            whitelist_misconfigured: 'This Worker’s Device ID allowlist needs to be fixed by its operator.',
            oauth_not_configured: 'Authorization is not configured on this Worker yet.',
            invalid_client_or_redirect_uri: 'This connection request is no longer valid. Start the connection again from your MCP client.',
          };
          fail(errors[result.error] || 'Could not start authorization. Please try again.');
          startBtn.disabled = false;
          return;
        }
        sessionId = result.sessionId;
        interval = Math.max(2, Number(result.intervalSeconds) || 5);
        codeEl.textContent = result.pairingCode;
        entry.hidden = true;
        approval.hidden = false;
        setStep(2);
        show('Waiting for you to approve this request in the Android app.');
        poll(version);
      } catch {
        if (version !== flowVersion) return;
        fail('Could not reach the Worker. Check your connection and try again.');
        startBtn.disabled = false;
      }
    });
    async function poll(version) {
      if (version !== flowVersion) return;
      try {
        const response = await fetch('/oauth/poll', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        const result = await response.json();
        if (version !== flowVersion) return;
        if (result.redirect) {
          setStep(3);
          show('Approved. Finishing authorization…');
          setTimeout(() => { if (version === flowVersion) location.assign(result.redirect); }, 650);
          return;
        }
        if (response.status === 429) {
          show('The Worker is busy. Waiting before checking again…');
          setTimeout(() => poll(version), Math.max(interval, Number(result.retryAfterSeconds) || interval) * 1000);
          return;
        }
        if (result.error === 'access_denied') {
          fail('You rejected this connection in the CanaryMCP Android app. Start again whenever you’re ready.');
          return;
        }
        if (!response.ok || result.error) {
          const errors = {
            session_expired: 'This authorization request expired. Start again from your MCP client.',
            invalid_session: 'This authorization request is no longer available. Start again from your MCP client.',
          };
          fail(errors[result.error] || 'Authorization could not be completed. Start the connection again from your MCP client.');
          return;
        }
        show('Waiting for you to approve this request in the Android app.');
        setTimeout(() => poll(version), Math.max(interval, Number(result.retryAfterSeconds) || interval) * 1000);
      } catch {
        if (version !== flowVersion) return;
        show('Network issue. Retrying the approval check…');
        setTimeout(() => poll(version), Math.min(30, interval * 2) * 1000);
      }
    }
    if (restartBtn) restartBtn.addEventListener('click', startOver);
  </script>
</body>
</html>`;
  return new Response(page, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'self'",
    },
  });
}
