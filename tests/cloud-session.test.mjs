import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';

// Exercise the actual browser and function entry points without a live account.
async function bundle(entry) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'cjs',
    external: ['@netlify/identity', '@netlify/database']
  });
  return new vm.Script(result.outputFiles[0].text);
}
const client = await bundle('js/auth-cloud.js');
const server = await bundle('netlify/functions/fairteams-state.mjs');
const user = { id: 'test-user', email: 'person@example.test' };
const remote = { state: { app_state: { categories: [{ pools: [] }] } } };
const ok = () => Response.json(remote);
const unauthorized = () => Response.json({ message: 'Bitte anmelden.' }, { status: 401 });

function browser(reply, { builder = false, initial = user } = {}) {
  const events = {};
  const elements = {};
  const requests = [];
  const statuses = [];
  const applied = [];
  const window = { addEventListener(name, fn) { events[name] = fn; } };
  if (builder) {
    window.getState = () => ({ categories: [] });
    window.applyImportedState = data => applied.push(data);
  }
  const document = {
    cookie: 'nf_jwt=old',
    addEventListener: window.addEventListener,
    getElementById(id) {
      return elements[id] ??= {
        style: {}, validity: { valid: true },
        addEventListener(name, fn) { events[id] = fn; },
        set textContent(value) { this.text = value; statuses.push(value); }
      };
    }
  };
  const identity = {
    getUser: async () => initial, handleAuthCallback: async () => null,
    login: async () => user, logout: async () => {},
    refreshSession: async () => { document.cookie = 'other=a; nf_jwt=renewed; nf_refresh=private'; }
  };
  client.runInNewContext({
    require: () => identity, window, document, URLSearchParams, location: { hash: '' },
    navigator: { onLine: true }, setTimeout: fn => queueMicrotask(fn), clearTimeout() {},
    fetch(url, options) {
      assert.equal(url, '/.netlify/functions/fairteams-state');
      requests.push(options);
      return reply(requests.length, options);
    }
  });
  return { events, elements, statuses, requests, applied, boot: events.DOMContentLoaded };
}

test('login view recognizes a successful cloud read without a state importer', async () => {
  const app = browser(ok);
  await app.boot();
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].headers.Authorization, 'Bearer renewed');
  assert.equal(app.requests[0].headers['X-Fairteams-User'], user.id);
  assert.equal(app.requests[0].redirect, 'error');
  assert.equal(app.elements.syncStatus.text, 'Cloud verbunden.');
  assert.equal(app.elements.authStatus.text, '');
});

test('temporary 401 followed by success shows no intermediate or stale errors', async () => {
  const app = browser(n => n === 1 ? unauthorized() : ok(), { initial: null });
  await app.boot();
  app.elements.authEmail.value = user.email;
  app.elements.authPassword.value = 'fixture';
  await app.events.signInBtn();
  assert.equal(app.requests.length, 2);
  assert.equal(app.elements.syncStatus.text, 'Cloud verbunden.');
  assert.equal(app.elements.authStatus.text, '');
  assert.equal(app.statuses.some(text => /fehlgeschlagen|ungültig|konnte nicht/i.test(text)), false);
});

test('persistent 401 permits a new login and reports only one actionable error', async () => {
  const app = browser(unauthorized);
  await app.boot();
  assert.equal(app.requests.length, 3);
  assert.equal(app.elements.signInBtn.disabled, false);
  assert.equal(app.elements.authUserLabel.text, 'Nicht angemeldet.');
  assert.match(app.elements.authStatus.text, /erneut anmelden/);
  assert.equal(app.elements.syncStatus.text, 'Nicht verbunden');
  assert.ok(!app.elements.authTabLabel.innerHTML.includes('Angemeldet'));
});

test('an empty cloud is a successful connection', async () => {
  const app = browser(() => Response.json({ state: null }));
  await app.boot();
  assert.equal(app.requests.length, 1);
  assert.match(app.elements.syncStatus.text, /Noch keine Daten/);
});

test('no upload on failed read, even after local changes', async () => {
  const app = browser(() => Response.json({ message: 'Dienst nicht verfügbar' }, { status: 503 }), { builder: true });
  await app.boot();
  app.events['fairteams:state-saved']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.requests.map(r => r.method), ['GET', 'GET', 'GET']);
  assert.match(app.elements.authStatus.text, /Dienst nicht verfügbar/);
  assert.equal(app.elements.syncStatus.text, '');
});

test('builder still imports the cloud state and can save subsequent edits', async () => {
  const app = browser(ok, { builder: true });
  await app.boot();
  assert.deepEqual(app.applied, [remote.state.app_state]);
  await app.events.cloudSaveBtn();
  assert.deepEqual(app.requests.map(r => r.method), ['GET', 'PUT']);
  assert.equal(app.requests[1].headers.Authorization, 'Bearer renewed');
});

test('late response after logout cannot overwrite the signed-out state', async () => {
  const pending = Promise.withResolvers();
  const app = browser(() => pending.promise, { builder: true });
  const boot = app.boot();
  await new Promise(resolve => setImmediate(resolve));
  await app.events.signOutBtn();
  pending.resolve(ok());
  await boot;
  assert.equal(app.applied.length, 0);
  assert.equal(app.elements.authStatus.text, 'Abgemeldet.');
  assert.equal(app.elements.syncStatus.text, 'Nicht verbunden');
});

function endpoint(session, verify) {
  const mod = { exports: {} };
  const queries = [];
  const identity = { getUser: async () => session, admin: { getUser: async () => session } };
  const db = { getDatabase: () => ({ sql: async (_, ...args) => { queries.push(args); return [remote.state]; } }) };
  server.runInNewContext({
    module: mod, Response, URL, AbortSignal, TextEncoder, fetch: verify,
    process: { env: { URL: 'https://site.example.test' } },
    require: name => name === '@netlify/identity' ? identity : db
  });
  const call = (headers, method = 'GET') => mod.exports.default(new Request('https://app.example.test/state', {
    headers, method, body: method === 'PUT' ? '{}' : undefined
  }));
  return { call, queries };
}

test('missing runtime identity uses only the configured Identity service for validation', async () => {
  let checked;
  const api = endpoint(null, async (url, opts) => {
    checked = [url.href, opts.headers.Authorization, opts.redirect];
    return Response.json({ ...user, confirmed_at: '2026-01-01' });
  });
  const response = await api.call({ Authorization: 'Bearer fixture', 'X-Fairteams-User': user.id });
  assert.equal(response.status, 200);
  assert.deepEqual(checked, ['https://site.example.test/.netlify/identity/user', 'Bearer fixture', 'error']);
  assert.deepEqual(await response.json(), remote);
  assert.equal(api.queries[0][0], user.id);
});

test('missing or rejected session never reads the database', async () => {
  const api = endpoint(null, unauthorized);
  assert.equal((await api.call({ 'X-Fairteams-User': user.id })).status, 401);
  assert.equal((await api.call({ Authorization: 'Bearer invalid' })).status, 401);
  assert.equal(api.queries.length, 0);
});

test('unconfirmed users, cross-origin writes and stale tabs cannot access account data', async () => {
  const unconfirmed = endpoint(user);
  assert.equal((await unconfirmed.call({})).status, 403);
  assert.equal(unconfirmed.queries.length, 0);
  const api = endpoint({ ...user, confirmedAt: '2026-01-01' });
  assert.equal((await api.call({ origin: 'https://other.example.test' }, 'PUT')).status, 403);
  assert.equal((await api.call({ 'X-Fairteams-User': 'previous' })).status, 409);
  assert.equal((await api.call({ origin: 'https://app.example.test', 'X-Fairteams-User': 'previous' }, 'PUT')).status, 409);
  assert.equal(api.queries.length, 0);
});

test('invalid cloud response is not mistaken for an empty account', async () => {
  const app = browser(() => Response.json({}), { builder: true });
  await app.boot();
  await app.events.cloudSaveBtn();
  assert.equal(app.requests.length, 1);
  assert.match(app.elements.authStatus.text, /ungültig/);
});

test('connection returns after a network failure without a blind upload', async () => {
  const app = browser(n => n <= 3 ? Response.json({}, { status: 503 }) : ok());
  await app.boot();
  app.events.online();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.requests.map(r => r.method), ['GET', 'GET', 'GET', 'GET']);
  assert.equal(app.elements.syncStatus.text, 'Cloud verbunden.');
  assert.equal(app.elements.authStatus.text, '');
});
