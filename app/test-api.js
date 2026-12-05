'use strict';
// Test d'intégration de l'API : banque d'adversaires, droits des admins d'équipe, création automatique de matchs via ICS.
// Lance un serveur temporaire (base JSON jetable) et un faux calendrier ICS local : node test-api.js
const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futstat-'));
const PORT = 3900 + Math.floor(Math.random() * 90), ICS_PORT = PORT + 100, BASE = `http://127.0.0.1:${PORT}`;
const ICS = ['BEGIN:VCALENDAR',
  'BEGIN:VEVENT', 'UID:e1', 'DTSTART:20270115T230000Z', 'SUMMARY:Pionniers Cadets vs. Académie Du Fleuve', 'LOCATION:Gymnase des Pionniers\\, 100 rue des Pionniers', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:e2', 'DTSTART:20270122T200000Z', 'SUMMARY:Pionniers Cadets vs Collège Nouveau-Venu', 'LOCATION:Centre sportif Laval', 'END:VEVENT',
  'END:VCALENDAR'].join('\r\n');
// Faux fournisseur OIDC (calqué sur Oracle : l'émetteur du jeton diffère de l'URL du domaine)
const OIDC_PORT = PORT + 200, OIDC_URL = `http://127.0.0.1:${OIDC_PORT}`, FAKE_ISS = 'https://identity.oraclecloud.com/';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
let nextIdentity = null; const codes = new Map();
const oidcServer = http.createServer((req, res) => {
  const u = new URL(req.url, OIDC_URL), json = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: FAKE_ISS, authorization_endpoint: OIDC_URL + '/authorize', token_endpoint: OIDC_URL + '/token', jwks_uri: OIDC_URL + '/jwks' });
  if (u.pathname === '/jwks') return json({ keys: [jwk] });
  if (u.pathname === '/authorize') {
    const code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), who: nextIdentity });
    res.writeHead(302, { Location: u.searchParams.get('redirect_uri') + '?code=' + code + '&state=' + u.searchParams.get('state') }); return res.end();
  }
  if (u.pathname === '/token') {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      const f = new URLSearchParams(body), c = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      const basic = 'Basic ' + Buffer.from('cid:sec').toString('base64');
      if (!c || req.headers.authorization !== basic || crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"invalid_grant"}'); }
      const head = b64({ alg: 'RS256', kid: 'k1' }), pay = b64({ iss: FAKE_ISS, aud: 'cid', exp: Math.floor(Date.now() / 1000) + 300, nonce: c.nonce, ...c.who });
      const sig = crypto.sign('RSA-SHA256', Buffer.from(head + '.' + pay), privateKey).toString('base64url');
      json({ access_token: 'x', id_token: head + '.' + pay + '.' + sig });
    });
    return;
  }
  res.writeHead(404); res.end();
});
const icsServer = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/calendar' }); res.end(ICS); });

let proc;
const api = async (method, url, body, token) => {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { /* vide */ }
  return { status: r.status, data };
};
const ok = async (...a) => { const r = await api(...a); assert(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.data)}`); return r.data; };

async function main() {
  await new Promise(r => icsServer.listen(ICS_PORT, '127.0.0.1', r));
  await new Promise(r => oidcServer.listen(OIDC_PORT, '127.0.0.1', r));
  proc = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: 'ignore', env: { ...process.env, PORT, DATA_FILE: path.join(dir, 'db.json'), ADMIN_PASSWORD: 'test-admin-pw', ALLOW_PRIVATE_ICS: '1', ICS_SYNC_HOURS: '0', AUTO_LIVE_TICK_SECONDS: '1', APP_TZ: 'America/Toronto', OIDC_ISSUER: OIDC_URL, OIDC_CLIENT_ID: 'cid', OIDC_CLIENT_SECRET: 'sec', PUBLIC_URL: BASE, OIDC_LABEL: 'Oracle' } });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/info'); break; } catch (e) { await new Promise(r => setTimeout(r, 200)); } }

  const root = (await ok('POST', '/api/admin/login', { username: 'admin', password: 'test-admin-pw' })).token;
  // Compte d'entraîneur limité à t1 (Pionniers Cadets)
  await ok('POST', '/api/admin/users', { username: 'coach1', password: 'coach-pass-1', scope: 'teams', teamIds: ['t1'] }, root);
  const coach = (await ok('POST', '/api/admin/login', { username: 'coach1', password: 'coach-pass-1' })).token;

  // 1. Banque d'adversaires : universelle, ouverte en lecture et en ajout à tous les admins
  const pub = await ok('GET', '/api/opponents');
  assert(pub.length >= 3 && pub.some(o => o.name === 'Collège Saint-Laurent'), 'banque initiale issue des matchs de test');
  const created = await ok('POST', '/api/admin/opponents', { name: 'Académie Des Érables', city: 'Québec' }, coach);
  const again = await ok('POST', '/api/admin/opponents', { name: 'academie des erables' }, root);
  assert.strictEqual(again.id, created.id, 'un nom déjà présent (accents/casse ignorés) est réutilisé');
  assert.strictEqual((await api('PUT', '/api/admin/opponents/' + created.id, { name: 'X' }, coach)).status, 403);
  assert.strictEqual((await api('DELETE', '/api/admin/opponents/' + created.id, null, coach)).status, 403);
  const ovC = await ok('GET', '/api/admin/overview', null, coach);
  assert(ovC.opponents.some(o => o.id === created.id) && ovC.venues.length >= 3, 'le coach voit les banques d\u2019adversaires et de lieux');

  // 2. Un admin d'équipe crée un match pour SON équipe avec la banque (adversaire + lieu) — pas pour une autre
  const g = await ok('POST', '/api/admin/games', { teamId: 't1', date: '2027-02-01', time: '16:00', opponentId: created.id, venueId: 'v1' }, coach);
  assert.strictEqual(g.opponent, 'Académie Des Érables'); assert.strictEqual(g.opponentId, created.id); assert.strictEqual(g.location, 'Gymnase des Pionniers');
  assert.strictEqual((await api('POST', '/api/admin/games', { teamId: 't3', date: '2027-02-01', time: '16:00', opponentId: created.id }, coach)).status, 403);
  // texte libre : ajouté automatiquement à la banque
  const g2 = await ok('POST', '/api/admin/games', { teamId: 't1', date: '2027-02-08', time: '16:00', opponent: 'École Libre' }, coach);
  assert(g2.opponentId && (await ok('GET', '/api/opponents')).some(o => o.id === g2.opponentId && o.name === 'École Libre'));
  assert.strictEqual((await api('POST', '/api/admin/games', { teamId: 't1', date: '2027-02-09', time: '16:00' }, coach)).status, 400);

  // 3. Renommer (admin général) met à jour les matchs liés ; supprimer garde le nom sur les matchs
  await ok('PUT', '/api/admin/opponents/' + created.id, { name: 'Académie des Érables 2' }, root);
  assert.strictEqual((await ok('GET', '/api/teams/t1')).games.find(x => x.id === g.id).opponent, 'Académie des Érables 2');
  await ok('DELETE', '/api/admin/opponents/' + created.id, null, root);
  const after = (await ok('GET', '/api/teams/t1')).games.find(x => x.id === g.id);
  assert.strictEqual(after.opponent, 'Académie des Érables 2'); assert.strictEqual(after.opponentId, '');

  // 4. Calendrier ICS : en enregistrant le lien, les matchs sont créés automatiquement, adversaires et lieux rattachés
  const before = (await ok('GET', '/api/teams/t1')).games.length;
  const t = await ok('PUT', '/api/admin/teams/t1', { icsUrl: `http://127.0.0.1:${ICS_PORT}/cal.ics` }, coach);
  assert(/2 ajouté/.test(t.icsMessage), 'synchronisation automatique : ' + JSON.stringify(t));
  const games = (await ok('GET', '/api/teams/t1')).games;
  assert.strictEqual(games.length, before + 2);
  const e1 = games.find(x => x.externalUid === 'e1'), e2 = games.find(x => x.externalUid === 'e2');
  assert.deepStrictEqual([e1.date, e1.time, e1.opponent, e1.venueId, e1.status], ['2027-01-15', '18:00', 'Académie Du Fleuve', 'v1', 'upcoming']);
  assert.strictEqual(e2.opponent, 'Collège Nouveau-Venu'); assert.strictEqual(e2.venueId, 'v3');
  const bank = await ok('GET', '/api/opponents');
  assert(bank.some(o => o.id === e2.opponentId && o.name === 'Collège Nouveau-Venu'), 'nouvel adversaire du calendrier ajouté à la banque');
  assert.strictEqual(bank.filter(o => o.name === 'Académie Du Fleuve').length, 1, 'pas de doublon pour un adversaire déjà connu');
  assert.strictEqual(e1.opponentId, bank.find(o => o.name === 'Académie Du Fleuve').id);
  // Un coach ne peut pas brancher un calendrier sur une équipe qui n'est pas la sienne
  assert.strictEqual((await api('PUT', '/api/admin/teams/t3', { icsUrl: `http://127.0.0.1:${ICS_PORT}/cal.ics` }, coach)).status, 403);
  // Resynchroniser ne duplique rien
  const r2 = await ok('POST', '/api/admin/teams/t1/ics/sync', null, coach);
  assert.strictEqual((await ok('GET', '/api/teams/t1')).games.length, before + 2); assert(/0 ajouté/.test(r2.message));
  console.log('OK — API : banque d\u2019adversaires, droits des admins d\u2019équipe, matchs créés par ICS');

  // 5. Passage automatique en direct à l'heure de la partie
  const local = off => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.now() + off * 60000)).map(x => [x.type, x.value])); return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }; };
  const started = await ok('POST', '/api/admin/games', { teamId: 't1', opponent: 'Début Auto', ...local(-5) }, coach);
  const old = await ok('POST', '/api/admin/games', { teamId: 't1', opponent: 'Trop Tard', ...local(-240) }, coach);
  const later = await ok('POST', '/api/admin/games', { teamId: 't1', opponent: 'Plus Tard', ...local(+120) }, coach);
  assert.strictEqual(started.status, 'upcoming');
  await new Promise(r => setTimeout(r, 2600));
  let gs = (await ok('GET', '/api/teams/t1')).games;
  const gl = gs.find(x => x.id === started.id);
  assert.deepStrictEqual([gl.status, gl.scoreFor, gl.scoreAgainst, gl.verified, gl.source], ['live', 0, 0, false, 'auto'], 'le match passe en direct à l\u2019heure de la partie');
  assert.strictEqual(gs.find(x => x.id === old.id).status, 'upcoming', 'un match commencé il y a longtemps ne passe pas en direct');
  assert.strictEqual(gs.find(x => x.id === later.id).status, 'upcoming');
  assert.strictEqual((await ok('GET', '/api/teams/t1')).team.stats.enDirect >= 1, true);
  // Un admin qui remet le match « à venir » : le passage automatique ne revient pas
  await ok('PUT', '/api/admin/games/' + started.id, { status: 'upcoming' }, coach);
  await new Promise(r => setTimeout(r, 2600));
  assert.strictEqual((await ok('GET', '/api/teams/t1')).games.find(x => x.id === started.id).status, 'upcoming');
  console.log('OK — API : passage automatique en direct');

  // 6. Connexion OIDC (Oracle) : l'accès admin doit d'abord être approuvé
  assert.deepStrictEqual(await ok('GET', '/api/auth/oidc/config'), { enabled: true, label: 'Oracle' });
  const oidcLogin = async (who, { badCookie } = {}) => {
    nextIdentity = who;
    const r1 = await fetch(BASE + '/api/auth/oidc/login', { redirect: 'manual' });
    assert.strictEqual(r1.status, 302);
    const cookie = badCookie ? 'fs_oidc=faux' : r1.headers.get('set-cookie').split(';')[0];
    const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
    const r3 = await fetch(r2.headers.get('location'), { redirect: 'manual', headers: { Cookie: cookie } });
    assert.strictEqual(r3.status, 302);
    return r3.headers.get('location');
  };
  const alice = { sub: 'sub-alice', email: 'Alice@Exemple.org', name: 'Alice Tremblay' }, bob = { sub: 'sub-bob', email: 'bob@exemple.org', name: 'Bob Roy' };

  assert.strictEqual(await oidcLogin(alice), '/admin#oidc_error=pending', 'première connexion : demande créée, pas d\u2019accès');
  assert.strictEqual(await oidcLogin(alice), '/admin#oidc_error=pending', 'toujours en attente');
  assert.strictEqual((await api('GET', '/api/admin/overview')).status, 401);
  let reqs = await ok('GET', '/api/admin/access-requests', null, root);
  assert.strictEqual(reqs.length, 1); assert.deepStrictEqual([reqs[0].status, reqs[0].email, reqs[0].name], ['pending', 'alice@exemple.org', 'Alice Tremblay']);
  assert(!('sub' in reqs[0]), 'l\u2019identifiant interne du fournisseur n\u2019est pas exposé');
  assert.strictEqual((await oidcLogin(alice, { badCookie: true })), '/admin#oidc_error=failed', 'cookie absent ou différent : refusé');

  // Un admin d'équipe n'accorde l'accès que pour ses propres équipes
  assert.strictEqual((await api('POST', `/api/admin/access-requests/${reqs[0].id}/approve`, { scope: 'all' }, coach)).status, 403);
  assert.strictEqual((await api('POST', `/api/admin/access-requests/${reqs[0].id}/approve`, { scope: 'teams', teamIds: ['t3'] }, coach)).status, 403);
  assert.strictEqual((await api('POST', `/api/admin/access-requests/${reqs[0].id}/approve`, { scope: 'teams', teamIds: [] }, coach)).status, 400);
  const acc = await ok('POST', `/api/admin/access-requests/${reqs[0].id}/approve`, { scope: 'teams', teamIds: ['t1'] }, coach);
  assert.deepStrictEqual([acc.name, acc.email, acc.all, acc.teamIds, acc.oidc], ['Alice Tremblay', 'alice@exemple.org', false, ['t1'], true]);
  assert.strictEqual((await ok('GET', '/api/admin/access-requests', null, root)).length, 0);

  const loc = await oidcLogin(alice);
  assert(loc.startsWith('/admin#oidc='), 'compte approuvé : connexion autorisée');
  const code = loc.split('=')[1];
  const sess = await ok('POST', '/api/auth/oidc/exchange', { code });
  assert.strictEqual(sess.all, false);
  assert.strictEqual((await api('POST', '/api/auth/oidc/exchange', { code })).status, 401, 'le code est à usage unique');
  const ovA = await ok('GET', '/api/admin/overview', null, sess.token);
  assert.deepStrictEqual(ovA.teams.map(t => t.id), ['t1'], 'portée limitée à l\u2019équipe accordée');
  assert.strictEqual((await api('POST', '/api/admin/login', { username: acc.username, password: 'nimporte' })).status, 401, 'pas de connexion par mot de passe');

  // Refus : les autorisations ne sont pas bonnes ; une demande supprimée peut être refaite
  assert.strictEqual(await oidcLogin(bob), '/admin#oidc_error=pending');
  const rb = (await ok('GET', '/api/admin/access-requests', null, root))[0];
  await ok('POST', `/api/admin/access-requests/${rb.id}/reject`, null, root);
  assert.strictEqual(await oidcLogin(bob), '/admin#oidc_error=denied', 'refusé : message sur les autorisations');
  assert.strictEqual((await ok('GET', '/api/admin/access-requests', null, root))[0].status, 'rejected');
  await ok('DELETE', `/api/admin/access-requests/${rb.id}`, null, root);
  assert.strictEqual(await oidcLogin(bob), '/admin#oidc_error=pending', 'demande supprimée : la personne peut en refaire une');
  // Un refus peut être revu : un admin général accepte ensuite, avec accès général
  const rb2 = (await ok('GET', '/api/admin/access-requests', null, root))[0];
  await ok('POST', `/api/admin/access-requests/${rb2.id}/reject`, null, root);
  const acc2 = await ok('POST', `/api/admin/access-requests/${rb2.id}/approve`, { scope: 'all' }, root);
  assert.strictEqual(acc2.all, true);
  assert((await oidcLogin(bob)).startsWith('/admin#oidc='));
  console.log('OK — API : connexion OIDC avec approbation des comptes');
}
main().then(() => 0, e => { console.error(e); return 1; }).then(code => { if (proc) proc.kill(); icsServer.close(); oidcServer.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(code); });
