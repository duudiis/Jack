// Does Google's Home API work for this Google account? Signs in once and lists homes, devices and
// what they report. It only reads: nothing in the home is changed, and no token is saved.
//
//   npm run home-check

import { spawn } from 'node:child_process';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import '../config.js'; // loads .env
import { GoogleHome } from '../googlehome.js';

const PORT = 8989;
export const REDIRECT = `http://127.0.0.1:${PORT}/oauth/callback`;

/** Waits for Google to send the person back to this PC, and returns what it sent: {code, state, error}. */
function waitForGoogle(state, onReady) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT);
      if (url.pathname !== '/oauth/callback' || url.searchParams.get('state') !== state) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }).end('<p style="font:18px sans-serif">Done. You can close this tab and go back to the terminal.</p>');
      finish(() => resolve(Object.fromEntries(url.searchParams)));
    });
    const timer = setTimeout(() => finish(() => reject(new Error('nobody signed in within 5 minutes'))), 5 * 60000);
    const finish = (then) => {
      clearTimeout(timer);
      server.close();
      then();
    };
    server.on('error', (e) => finish(() => reject(e)));
    server.listen(PORT, '127.0.0.1', onReady);
  });
}

function openInBrowser(url) {
  if (process.platform !== 'win32') return;
  spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

const brief = (state) =>
  Object.entries(state.traits || {})
    .map(([trait, t]) => `${trait} ${JSON.stringify(t.state || {})}`)
    .join('  ')
    .slice(0, 300);

export async function check(google, { open = openInBrowser, print = console.log } = {}) {
  if (!google.ready) {
    print('Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in .env.');
    return false;
  }
  const pending = google.startSignIn(REDIRECT);
  const back = await waitForGoogle(pending.state, () => {
    print(`Sign in with Google in the page that opens. If none does, open this address:\n\n${pending.url}\n`);
    open(pending.url);
  });
  if (back.error) {
    print(`RESULT: Google did not allow the sign-in: ${back.error}`);
    return false;
  }
  const { access, refresh, scope } = await google.finishSignIn(pending, back);
  print(`1. Signed in. Stays connected: ${refresh ? 'yes' : 'no'}. Access given: ${scope}`);
  let step = 'homes';
  try {
    const homes = await google.homes(access);
    print(`2. Homes: ${homes.map((h) => h.displayName).join(', ') || 'none'}`);
    step = 'the device list';
    const found = await google.resources(access);
    print(`3. Devices, rooms and scenes: ${found.length}`);
    for (const r of found) print(`   ${r.displayName || '(no name)'}  [${r.type}]  ${(r.supportedTraits || []).join(', ')}`);
    step = 'statuses';
    const states = await google.states(access);
    print(`4. Statuses: ${states.length}`);
    for (const s of states) print(`   ${s.displayName || s.id}  ${s.resourceConnectivityState || ''}  ${brief(s)}`);
    const works = found.length > 0 && states.length > 0;
    print(works ? '\nRESULT: it works on this account.' : '\nRESULT: Google let us in, but the list or the statuses came back empty.');
    return works;
  } catch (e) {
    print(`\nRESULT: Google refused ${step}: ${e.message}${e.status ? ` (HTTP ${e.status}${e.code ? `, ${e.code}` : ''})` : ''}`);
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  check(new GoogleHome())
    .catch((e) => (console.log(`\nRESULT: it stopped: ${e.message}`), false))
    .then((ok) => (process.exitCode = ok ? 0 : 1));
}
