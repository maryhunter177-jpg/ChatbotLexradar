import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const principal = { id: 'synthetic-user', username: 'equipe', name: 'Equipe', role: 'admin' };

async function panel(handler = async () => ({})) {
  const elements = new Map(), requests = [];
  class Element {
    constructor() {
      this.value = ''; this.dataset = {}; this.style = {}; this.children = []; this.listeners = {}; this.attributes = {};
      const classes = new Set();
      this.classList = { toggle(name, force) { if (force ?? !classes.has(name)) classes.add(name); else classes.delete(name); }, add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
    }
    replaceChildren(...items) { this.children = items; this.value = items.find(item => item.selected)?.value || items[0]?.value || ''; }
    add(item) { this.children.push(item); if (item.selected) this.value = item.value; }
    append(item) { this.children.push(item); }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    removeAttribute(name) { delete this.attributes[name]; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    focus() {}
    get selectedOptions() { return this.children.filter(item => item.selected || item.value === this.value); }
  }
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) elements.set(id, new Element());
  const context = vm.createContext({ crypto, URL, URLSearchParams, confirm: () => true,
    document: { querySelector: selector => elements.get(selector.slice(1)), createElement: () => new Element(), addEventListener() {}, visibilityState: 'visible' },
    window: { addEventListener() {} },
    Option: class { constructor(text, value, _default = false, selected = false) { Object.assign(this, { text, value, selected }); } },
    fetch: async (path, options = {}) => {
      if (path === '/connector/status') return { ok: false };
      requests.push({ path, ...options });
      const result = await handler(path, options);
      const status = result.__status || 200;
      return { ok: status < 400, status, json: async () => result };
    }
  });
  vm.runInContext(script, context);
  const run = source => vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  // Isolate session bootstrapping from the independently covered area loaders.
  run(`window.location={protocol:'https:',origin:'https://equipe.example'};load=async()=>{await api('/api/status');};loadAttendance=async()=>{await api('/api/attendance/settings');};`);
  return { run, elements, requests };
}

test('a fresh page restores the cookie principal without a bearer, storage or password', async () => {
  for (let reload = 0; reload < 2; reload++) {
    const ui = await panel(async path => path === '/api/team/session' ? { cookieSession: true, principal, expiresAt: '2026-12-01T10:00:00Z' } : {});
    assert.equal(await ui.run('restoreTeamSession()'), true);
    assert.equal(ui.run('hasTeamSession()'), true);
    assert.equal(ui.run('teamToken'), '');
    assert.equal(ui.run('canManage()'), true);
    assert.equal(ui.run('expansionAllowed()'), true);
    assert.equal(ui.elements.get('teamLoginButton').classList.contains('hidden'), true);
    assert.equal(ui.elements.get('teamLogout').classList.contains('hidden'), false);
    assert.equal(ui.elements.get('teamPassword').value, '');
    assert.deepEqual(ui.requests.map(request => request.path), ['/api/team/session', '/api/status']);
    for (const request of ui.requests) {
      assert.equal(request.credentials, 'same-origin');
      assert.equal(request.headers.authorization, undefined);
    }
  }
});

test('the login opts into cookie sessions and keeps bearer credentials out of later requests', async () => {
  const ui = await panel(async path => path === '/api/team/login' ? { cookieSession: true, principal } : {});
  ui.run(`$('#teamUsername').value='equipe';$('#teamPassword').value='synthetic-password';`);
  await ui.run(`$('#teamLoginButton').onclick()`);
  const login = ui.requests.find(request => request.path === '/api/team/login');
  assert.equal(login.headers['x-panel-session'], 'cookie');
  assert.equal(login.credentials, 'same-origin');
  assert.equal(ui.run('teamCookieSession'), true);
  assert.equal(ui.run('teamToken'), '');
  assert.equal(ui.elements.get('teamPassword').value, '');
  assert.equal(ui.requests.find(request => request.path === '/api/status').headers.authorization, undefined);
});

test('an expired cookie clears private state and shows login, but a wrong account password does not log out', async () => {
  let status = 401;
  const ui = await panel(async () => ({ __status: status, error: 'Sessão expirada' }));
  ui.run(`teamCookieSession=true;teamPrincipal=${JSON.stringify(principal)};state={instances:[]};leads=[{id:'private'}];teamView=true;`);
  await assert.rejects(ui.run(`api('/api/team/account',{method:'PUT'})`), { status: 401 });
  assert.equal(ui.run('hasTeamSession()'), true);
  await assert.rejects(ui.run(`api('/api/status')`), { status: 401 });
  assert.equal(ui.run('hasTeamSession()'), false);
  assert.equal(ui.run('teamPrincipal'), null);
  assert.equal(ui.run('state'), null);
  assert.equal(ui.run('leads.length'), 0);
  assert.equal(ui.elements.get('teamLoginButton').classList.contains('hidden'), false);
  status = 200;
});

test('failed logout stays visibly authenticated and permits retry instead of pretending to revoke a cookie', async () => {
  let fail = true;
  const ui = await panel(async () => { if (fail) throw new Error('Network unavailable'); return { ok: true }; });
  ui.run(`teamCookieSession=true;teamPrincipal=${JSON.stringify(principal)};teamView=true;renderAccessState();`);
  await ui.run(`$('#teamLogout').onclick()`);
  assert.equal(ui.run('hasTeamSession()'), true);
  assert.match(ui.elements.get('teamLoginNotice').textContent, /clique em Sair novamente/);
  fail = false;
  await ui.run(`$('#teamLogout').onclick()`);
  assert.equal(ui.run('hasTeamSession()'), false);
  assert.equal(ui.run('teamPrincipal'), null);
});

test('late restoration cannot revive a logged-out session and local connectors never restore team cookies', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const ui = await panel(async () => pending);
  const restoration = ui.run('restoreTeamSession()');
  ui.run('clearTeamAuthentication()');
  finish({ cookieSession: true, principal });
  assert.equal(await restoration, false);
  assert.equal(ui.run('hasTeamSession()'), false);
  const connector = await panel();
  connector.run('connectorMode=true;');
  assert.equal(await connector.run('restoreTeamSession()'), false);
  assert.equal(connector.requests.length, 0);
});

test('a late API result cannot repopulate private views or log out a newer session', async () => {
  for (const status of [200, 401]) {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const ui = await panel(async () => pending);
    ui.run(`teamCookieSession=true;teamPrincipal=${JSON.stringify(principal)};teamView=true;`);
    const result = ui.run(`api('/api/status')`);
    ui.run(`clearTeamAuthentication();teamCookieSession=true;teamPrincipal={id:'newer-user',username:'other',role:'admin'};`);
    finish({ __status: status, private: 'old-session-data' });
    await assert.rejects(result, { status: 409 });
    assert.equal(ui.run('teamPrincipal.id'), 'newer-user');
    assert.equal(ui.run('hasTeamSession()'), true);
  }
});
