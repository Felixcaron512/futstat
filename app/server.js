'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const dns = require('dns');
const net = require('net');
const store = require('./lib/store');
const { buildICS } = require('./lib/ics');
const { parseICS, deriveOpponent, norm } = require('./lib/icsparse');
const { hashPassword, verifyPassword } = require('./lib/auth');
const { migrate, mergeInto, CURRENT } = require('./lib/migrate');
const { fullAddress } = require('./lib/ics');
const { PLACEHOLDER, ensureOpponent } = require('./lib/opponents');
const { startLiveGames } = require('./lib/autolive');
const { createOidc } = require('./lib/oidc');
const PKG = require('./package.json');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'futstat-test';
const APP_TZ = process.env.APP_TZ || 'America/Toronto';
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ICS_SYNC_HOURS = Number(process.env.ICS_SYNC_HOURS || 6);
const AUTO_LIVE_MINUTES = Number(process.env.AUTO_LIVE_MINUTES ?? 90); // 0 = désactivé
const oidc = createOidc(process.env);
if (!process.env.ADMIN_PASSWORD) console.warn('[FutStat] ADMIN_PASSWORD non défini : le mot de passe de test « futstat-test » est utilisé.');

const app = express();
app.disable('x-powered-by');
const jsonSmall = express.json({ limit: '4mb' });   // images (base64) et fichiers .ics
const jsonBig = express.json({ limit: '40mb' });    // import d'une sauvegarde (avec images)
app.use((req, res, next) => (req.path === '/api/admin/import' ? next() : jsonSmall(req, res, next)));

/* ---------- Utilitaires ---------- */
const db = () => store.load();
const uid = () => crypto.randomBytes(4).toString('hex');
const clean = (v, max = 80) => String(v ?? '').trim().slice(0, max);
const fail = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
const bad = msg => fail(400, msg);
const byName = (a, b) => a.name.localeCompare(b.name, 'fr');
const byWhen = (a, b) => (a.date + a.time).localeCompare(b.date + b.time);
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const STATUSES = ['upcoming', 'live', 'final'];

const hits = new Map();
function limit(name, max, ms) {
  return (req, res, next) => {
    const k = name + ':' + req.ip, now = Date.now();
    let h = hits.get(k);
    if (!h || h.t < now) { h = { n: 0, t: now + ms }; hits.set(k, h); }
    if (++h.n > max) return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans un instant.' });
    next();
  };
}
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (h.t < n) hits.delete(k); }, 60000).unref();

function parseScore(v) {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < 0 || n > 99) throw bad('Les scores doivent être des entiers entre 0 et 99.');
  return n;
}
const pubTeam = (t, d) => { const { icsUrl, icsSync, ...rest } = t; return { ...rest, stats: d.stats[t.id] || store.emptyStats() }; };

/* ---------- Temps réel (Server-Sent Events) ---------- */
const clients = new Set();
let bTimer = null;
function broadcast() {
  clearTimeout(bTimer);
  bTimer = setTimeout(() => { for (const c of clients) c.write(`event: update\ndata: ${Date.now()}\n\n`); }, 120);
}
const commit = () => { store.commit(); broadcast(); };

/* ---------- Passage automatique « en direct » à l'heure de la partie ---------- */
function tickLive() { try { if (startLiveGames(db(), { tz: APP_TZ, windowMin: AUTO_LIVE_MINUTES })) commit(); } catch (e) { console.warn('[Direct]', e.message); } }
if (AUTO_LIVE_MINUTES > 0) { setInterval(tickLive, Number(process.env.AUTO_LIVE_TICK_SECONDS || 30) * 1000).unref(); setTimeout(tickLive, 2000).unref(); }

app.get('/api/stream', (req, res) => {
  if (clients.size >= 500) return res.status(503).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  clients.add(res);
  res.on('close', () => clients.delete(res)); // res (et non req) : req « close » se déclenche dès la fin de la requête
});
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

/* ---------- Images téléversées (logos / photos) ---------- */
const IMG_RE = /^\/uploads\/[a-f0-9]{16}\.(png|jpg|webp)$/;
const uploadPath = url => path.join(store.UPLOAD_DIR, path.basename(url));
function dropUpload(url) { if (url && IMG_RE.test(url)) fs.unlink(uploadPath(url), () => {}); }
function imgField(v) {
  const url = clean(v, 60);
  if (url === '') return '';
  if (!IMG_RE.test(url) || !fs.existsSync(uploadPath(url))) throw bad('Image invalide : téléversez-la d\u2019abord.');
  return url;
}
function sniff(buf) {
  if (buf.length > 12 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}
app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: '7d', setHeaders: res => res.setHeader('X-Content-Type-Options', 'nosniff') }));

/* ---------- API publique ---------- */
app.get('/api/info', (req, res) => res.json({ name: 'FutStat', version: PKG.version, sourceUrl: process.env.SOURCE_URL || '', contactEmail: process.env.CONTACT_EMAIL || '' }));
app.get('/api/venues', (req, res) => res.json(db().venues.slice().sort(byName)));
app.get('/api/opponents', (req, res) => res.json(db().opponents.slice().sort(byName)));

app.get('/api/schools', (req, res) => {
  const d = db();
  res.json(d.schools.map(s => ({ ...s, teamCount: d.teams.filter(t => t.schoolId === s.id).length })).sort(byName));
});

app.get('/api/schools/:id', (req, res) => {
  const d = db();
  const school = d.schools.find(s => s.id === req.params.id);
  if (!school) throw fail(404, 'École introuvable.');
  res.json({ school, teams: d.teams.filter(t => t.schoolId === school.id).map(t => pubTeam(t, d)).sort(byName), venues: d.venues.filter(v => v.schoolId === school.id).sort(byName) });
});

app.get('/api/teams/:id', (req, res) => {
  const d = db();
  const team = d.teams.find(t => t.id === req.params.id);
  if (!team) throw fail(404, 'Équipe introuvable.');
  res.json({
    team: pubTeam(team, d),
    school: d.schools.find(s => s.id === team.schoolId),
    players: d.players.filter(p => p.teamId === team.id).sort((a, b) => a.number - b.number),
    games: d.games.filter(g => g.teamId === team.id).sort(byWhen),
    venues: d.venues.filter(v => d.games.some(g => g.teamId === team.id && g.venueId === v.id))
  });
});

app.get('/api/teams/:id/calendar.ics', (req, res) => {
  const d = db();
  const team = d.teams.find(t => t.id === req.params.id);
  if (!team) throw fail(404, 'Équipe introuvable.');
  const school = d.schools.find(s => s.id === team.schoolId);
  const ics = buildICS(team, school, d.games.filter(g => g.teamId === team.id).sort(byWhen), new Date(), 60, d.venues);
  const slug = team.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'equipe';
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="futstat-${slug}.ics"` });
  res.send(ics);
});

// Soumission publique d'un score (en direct ou final) : toujours « non vérifié »
app.post('/api/games/:id/score', limit('score', 20, 60000), (req, res) => {
  const d = db();
  const g = d.games.find(x => x.id === req.params.id);
  if (!g) throw fail(404, 'Match introuvable.');
  if (g.status === 'final' && g.verified) throw fail(409, 'Ce score final est vérifié : seul un administrateur peut le modifier.');
  const { status } = req.body || {};
  if (status !== 'live' && status !== 'final') throw bad('Choisissez « En cours (en direct) » ou « Score final ».');
  const sf = parseScore(req.body.scoreFor), sa = parseScore(req.body.scoreAgainst);
  Object.assign(g, { status, scoreFor: sf, scoreAgainst: sa, verified: false, source: 'public', updatedAt: new Date().toISOString() });
  commit();
  res.json(g);
});

/* ---------- Authentification (admins globaux ou limités à des équipes) ---------- */
const sessions = new Map(); // jeton -> { uid, exp }
const ROOT = { id: 'root', username: 'admin', name: 'Administrateur principal', email: ADMIN_EMAIL, all: true, teamIds: [] };

app.post('/api/admin/login', limit('login', 10, 60000), (req, res) => {
  const { username, password } = req.body || {};
  const u = clean(username, 120).toLowerCase(); // identifiant ou courriel
  let user = null;
  if (!u || u === 'admin' || (ADMIN_EMAIL && u === ADMIN_EMAIL)) {
    const a = crypto.createHash('sha256').update(String(password ?? '')).digest(), b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
    if (crypto.timingSafeEqual(a, b)) user = ROOT;
  } else {
    const found = db().users.find(x => x.username === u || (x.email && x.email === u));
    if (found && verifyPassword(password, found.passwordHash)) user = found;
  }
  if (!user) throw fail(401, 'Identifiant ou mot de passe incorrect.');
  res.json({ token: openSession(user), name: user.name, all: !!user.all });
});
function openSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { uid: user.id, exp: Date.now() + 8 * 3600 * 1000 });
  return token;
}

/* ---------- Connexion OIDC (Oracle) : l'accès admin doit d'abord être approuvé ---------- */
const cookieOf = (req, name) => { const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '=')); return m ? decodeURIComponent(m.slice(name.length + 1)) : ''; };
const oidcCodes = new Map(); // code à usage unique (60 s) échangé par la page /admin contre une session
setInterval(() => { const n = Date.now(); for (const [k, v] of oidcCodes) if (v.exp < n) oidcCodes.delete(k); }, 30000).unref();
const COOKIE_ATTRS = () => `Path=/api/auth/oidc; HttpOnly; SameSite=Lax${oidc.secureCookie ? '; Secure' : ''}`;

app.get('/api/auth/oidc/config', (req, res) => res.json({ enabled: oidc.enabled, label: oidc.label }));
app.get('/api/auth/oidc/login', limit('oidc', 20, 60000), ah(async (req, res) => {
  if (!oidc.enabled) throw bad('La connexion OIDC n\u2019est pas configurée.');
  let b;
  try { b = await oidc.begin(); } catch (e) { console.warn('[OIDC]', e.message); return res.redirect('/admin#oidc_error=failed'); }
  res.setHeader('Set-Cookie', `fs_oidc=${b.cookie}; Max-Age=600; ${COOKIE_ATTRS()}`);
  res.redirect(b.url);
}));
app.get('/api/auth/oidc/callback', limit('oidc', 20, 60000), ah(async (req, res) => {
  res.setHeader('Set-Cookie', `fs_oidc=; Max-Age=0; ${COOKIE_ATTRS()}`);
  const back = code => res.redirect('/admin#oidc_error=' + code);
  if (!oidc.enabled || req.query.error || !req.query.code || !req.query.state) return back('failed');
  let who;
  try { who = await oidc.finish({ code: String(req.query.code), state: String(req.query.state), cookie: cookieOf(req, 'fs_oidc') }); }
  catch (e) { console.warn('[OIDC]', e.message); return back('failed'); }
  const d = db();
  const user = d.users.find(u => u.oidcSub === who.sub);
  if (user) { // compte approuvé : code à usage unique, échangé par la page d'administration
    const code = crypto.randomBytes(18).toString('base64url');
    oidcCodes.set(code, { uid: user.id, exp: Date.now() + 60000 });
    return res.redirect('/admin#oidc=' + code);
  }
  const r = d.accessRequests.find(x => x.sub === who.sub);
  if (r) return back(r.status === 'rejected' ? 'denied' : 'pending'); // refusé : « autorisations non valides » ; sinon en attente
  if (d.accessRequests.length >= 500) return back('failed');
  d.accessRequests.push({ id: 'r' + uid(), sub: who.sub, email: who.email, name: who.name, status: 'pending', createdAt: new Date().toISOString(), decidedAt: '', decidedBy: '' });
  commit();
  back('pending');
}));
app.post('/api/auth/oidc/exchange', limit('oidc', 20, 60000), (req, res) => {
  const code = String((req.body || {}).code || ''), c = oidcCodes.get(code);
  oidcCodes.delete(code);
  const user = c && c.exp > Date.now() && db().users.find(u => u.id === c.uid);
  if (!user) throw fail(401, 'Connexion expirée. Recommencez.');
  res.json({ token: openSession(user), name: user.name, all: !!user.all });
});

function requireAdmin(req, res, next) {
  const token = (req.get('Authorization') || '').replace(/^Bearer /, '');
  const s = sessions.get(token);
  if (!token) return next(fail(401, 'Authentification requise.'));
  const user = s && s.exp > Date.now() ? (s.uid === 'root' ? ROOT : db().users.find(x => x.id === s.uid)) : null;
  if (!user) { sessions.delete(token); return next(fail(401, 'Session expirée. Reconnectez-vous.')); }
  req.user = user; req.token = token;
  next();
}
app.use('/api/admin', (req, res, next) => (req.path === '/login' ? next() : requireAdmin(req, res, next)));

const myTeams = req => (req.user.all ? db().teams.map(t => t.id) : (req.user.teamIds || []));
function ensureTeam(req, teamId) {
  if (req.user.all || (req.user.teamIds || []).includes(teamId)) return;
  throw fail(403, 'Vous n\u2019avez pas accès à cette équipe.');
}
function ensureAll(req) { if (!req.user.all) throw fail(403, 'Réservé aux administrateurs généraux.'); }
const dropSessions = userId => { for (const [t, s] of sessions) if (s.uid === userId) sessions.delete(t); };

app.post('/api/admin/logout', (req, res) => { sessions.delete(req.token); res.json({ ok: true }); });

app.get('/api/admin/overview', (req, res) => {
  const d = db();
  const ids = new Set(myTeams(req));
  const teams = d.teams.filter(t => ids.has(t.id));
  const schoolIds = new Set(teams.map(t => t.schoolId));
  res.json({
    me: { name: req.user.name, username: req.user.username, all: !!req.user.all, teamIds: req.user.teamIds || [] },
    schools: req.user.all ? d.schools : d.schools.filter(s => schoolIds.has(s.id)),
    teams,
    players: d.players.filter(p => ids.has(p.teamId)),
    games: d.games.filter(g => ids.has(g.teamId)).sort(byWhen),
    venues: d.venues,
    opponents: d.opponents.slice().sort(byName),
    stats: d.stats
  });
});

/* ---------- Téléversement d'images ---------- */
app.post('/api/admin/upload', limit('upload', 30, 60000), (req, res) => {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec((req.body && req.body.data) || '');
  if (!m) throw bad('Image invalide (PNG, JPEG ou WebP).');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1.5 * 1024 * 1024) throw bad('Image trop lourde (1,5 Mo maximum).');
  const ext = sniff(buf);
  if (!ext) throw bad('Le contenu du fichier n\u2019est pas une image valide.');
  fs.mkdirSync(store.UPLOAD_DIR, { recursive: true });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(store.UPLOAD_DIR, name), buf);
  res.status(201).json({ url: '/uploads/' + name });
});

/* ---------- Écoles ---------- */
app.post('/api/admin/schools', (req, res) => {
  ensureAll(req);
  const name = clean(req.body.name, 100);
  if (!name) throw bad('Le nom de l\u2019école est requis.');
  const s = { id: 's' + uid(), name, logo: req.body.logo !== undefined ? imgField(req.body.logo) : '' };
  db().schools.push(s); commit(); res.status(201).json(s);
});
app.put('/api/admin/schools/:id', (req, res) => {
  ensureAll(req);
  const s = db().schools.find(x => x.id === req.params.id);
  if (!s) throw fail(404, 'École introuvable.');
  const name = clean(req.body.name ?? s.name, 100);
  if (!name) throw bad('Le nom de l\u2019école est requis.');
  if (req.body.logo !== undefined) { const l = imgField(req.body.logo); if (l !== s.logo) dropUpload(s.logo); s.logo = l; }
  s.name = name; commit(); res.json(s);
});
app.delete('/api/admin/schools/:id', (req, res) => {
  ensureAll(req);
  const d = db();
  const s = d.schools.find(x => x.id === req.params.id);
  if (!s) throw fail(404, 'École introuvable.');
  const teams = d.teams.filter(t => t.schoolId === s.id), teamIds = new Set(teams.map(t => t.id));
  dropUpload(s.logo); teams.forEach(t => { dropUpload(t.logo); dropUpload(t.photo); });
  d.venues.forEach(v => { if (v.schoolId === s.id) v.schoolId = ''; });
  d.schools = d.schools.filter(x => x.id !== s.id);
  d.teams = d.teams.filter(t => !teamIds.has(t.id));
  d.players = d.players.filter(p => !teamIds.has(p.teamId));
  d.games = d.games.filter(g => !teamIds.has(g.teamId));
  commit(); res.json({ ok: true });
});

/* ---------- Équipes ---------- */
function icsUrlField(v) {
  const u = clean(v, 500);
  if (u === '') return '';
  let parsed;
  try { parsed = new URL(u.replace(/^webcal:/i, 'https:')); } catch { throw bad('Lien de calendrier invalide.'); }
  if (!/^https?:$/.test(parsed.protocol)) throw bad('Le lien du calendrier doit commencer par https:// ou webcal://.');
  return u;
}
function teamFields(req, t, creating) {
  const b = req.body, d = db();
  if (b.schoolId !== undefined && b.schoolId !== t.schoolId) {
    if (!creating) ensureAll(req);
    if (!d.schools.some(s => s.id === b.schoolId)) throw bad('École invalide.');
    t.schoolId = b.schoolId;
  }
  if (b.name !== undefined) t.name = clean(b.name, 100);
  if (b.category !== undefined) t.category = clean(b.category, 40);
  for (const k of ['logo', 'photo']) {
    if (b[k] !== undefined) { const v = imgField(b[k]); if (v !== t[k]) dropUpload(t[k]); t[k] = v; }
  }
  if (b.icsUrl !== undefined) { t.icsUrl = icsUrlField(b.icsUrl); if (!t.icsUrl) delete t.icsSync; }
  if (!t.schoolId || !t.name) throw bad('L\u2019école et le nom de l\u2019équipe sont requis.');
  return t;
}
// Un nouveau lien de calendrier est synchronisé tout de suite : les matchs sont créés sans autre geste
async function autoSync(team, prevUrl) {
  if (!team.icsUrl || team.icsUrl === prevUrl) return team;
  try { const r = await syncTeam(team); return { ...team, icsMessage: summarize(r) }; }
  catch (e) { return { ...team, icsError: e.message }; }
}
app.post('/api/admin/teams', ah(async (req, res) => {
  ensureAll(req);
  const t = teamFields(req, { id: 't' + uid(), category: '', logo: '', photo: '' }, true);
  db().teams.push(t); commit();
  res.status(201).json(await autoSync(t, ''));
}));
app.put('/api/admin/teams/:id', ah(async (req, res) => {
  const t = db().teams.find(x => x.id === req.params.id);
  if (!t) throw fail(404, 'Équipe introuvable.');
  ensureTeam(req, t.id);
  const prev = t.icsUrl || '';
  teamFields(req, t, false); commit();
  res.json(await autoSync(t, prev));
}));
app.delete('/api/admin/teams/:id', (req, res) => {
  ensureAll(req);
  const d = db();
  const t = d.teams.find(x => x.id === req.params.id);
  if (!t) throw fail(404, 'Équipe introuvable.');
  dropUpload(t.logo); dropUpload(t.photo);
  d.teams = d.teams.filter(x => x.id !== t.id);
  d.players = d.players.filter(p => p.teamId !== t.id);
  d.games = d.games.filter(g => g.teamId !== t.id);
  d.users.forEach(u => { u.teamIds = (u.teamIds || []).filter(id => id !== t.id); });
  commit(); res.json({ ok: true });
});

/* ---------- Joueurs ---------- */
function playerFields(req, p) {
  const b = req.body, d = db();
  if (b.teamId !== undefined) {
    if (!d.teams.some(t => t.id === b.teamId)) throw bad('Équipe invalide.');
    ensureTeam(req, b.teamId);
    p.teamId = b.teamId;
  }
  if (b.name !== undefined) p.name = clean(b.name, 80);
  if (b.number !== undefined) {
    const n = Number(b.number);
    if (b.number === '' || !Number.isInteger(n) || n < 0 || n > 99) throw bad('Le numéro de chandail doit être un entier entre 0 et 99.');
    p.number = n;
  }
  if (!p.teamId || !p.name || p.number == null) throw bad('L\u2019équipe, le nom et le numéro sont requis.');
  return p;
}
app.post('/api/admin/players', (req, res) => {
  const p = playerFields(req, { id: 'p' + uid() });
  db().players.push(p); commit(); res.status(201).json(p);
});
app.put('/api/admin/players/:id', (req, res) => {
  const p = db().players.find(x => x.id === req.params.id);
  if (!p) throw fail(404, 'Joueur introuvable.');
  ensureTeam(req, p.teamId);
  playerFields(req, p); commit(); res.json(p);
});
app.delete('/api/admin/players/:id', (req, res) => {
  const d = db();
  const p = d.players.find(x => x.id === req.params.id);
  if (!p) throw fail(404, 'Joueur introuvable.');
  ensureTeam(req, p.teamId);
  d.players = d.players.filter(x => x.id !== p.id);
  d.games.forEach(g => { if (g.sheet) { g.sheet.lineup = g.sheet.lineup.filter(i => i !== p.id); g.sheet.events.forEach(e => { if (e.playerId === p.id) e.playerId = null; }); } });
  commit(); res.json({ ok: true });
});

/* ---------- Matchs ---------- */
function gameFields(req, g) {
  const b = req.body, d = db();
  const before = { sf: g.scoreFor, sa: g.scoreAgainst, st: g.status, d: g.date, t: g.time };
  if (b.teamId !== undefined) {
    if (!d.teams.some(t => t.id === b.teamId)) throw bad('Équipe invalide.');
    ensureTeam(req, b.teamId);
    g.teamId = b.teamId;
  }
  if (b.date !== undefined) { if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date)) throw bad('Date invalide (format AAAA-MM-JJ).'); g.date = b.date; }
  if (b.time !== undefined) { if (!/^\d{2}:\d{2}$/.test(b.time)) throw bad('Heure invalide (format HH:MM).'); g.time = b.time; }
  // Adversaire : choisi dans la banque (opponentId) ou saisi en texte libre (ajouté alors à la banque)
  let newOpponent = null;
  if (b.opponentId) {
    const o = d.opponents.find(x => x.id === b.opponentId);
    if (!o) throw bad('Adversaire invalide.');
    g.opponentId = o.id; g.opponent = o.name;
  } else if (b.opponent !== undefined || b.opponentId === '') {
    newOpponent = clean(b.opponent ?? '', 100);
    if (!newOpponent) throw bad('Choisissez un adversaire dans la banque.');
  }
  if (b.location !== undefined) g.location = clean(b.location, 120);
  if (b.tournament !== undefined) g.tournament = clean(b.tournament, 80);
  if (b.venueId !== undefined) {
    const prev = d.venues.find(v => v.id === g.venueId), next = d.venues.find(v => v.id === b.venueId);
    if (b.venueId && !next) throw bad('Lieu invalide.');
    // Si le lieu change et que le texte du lieu est vide ou reprenait l'ancien nom, on le met à jour
    if (next && (!g.location || (prev && g.location === prev.name))) g.location = next.name;
    g.venueId = b.venueId || '';
  }
  if (b.status !== undefined) { if (!STATUSES.includes(b.status)) throw bad('Statut invalide.'); g.status = b.status; }
  // Un admin qui remet lui-même un match en « à venir » désactive le passage automatique pour ce match (jusqu'à un changement d'heure)
  if (b.status === 'upcoming' && before.st !== 'upcoming') g.noAutoLive = true;
  if (g.date !== before.d || g.time !== before.t) delete g.noAutoLive;
  if (!g.teamId || !g.date || !g.time || !(g.opponent || newOpponent)) throw bad('L\u2019équipe, la date, l\u2019heure et l\u2019adversaire sont requis.');
  if (g.status === 'upcoming') {
    g.scoreFor = null; g.scoreAgainst = null; g.verified = false;
  } else {
    if (b.scoreFor !== undefined) g.scoreFor = parseScore(b.scoreFor);
    if (b.scoreAgainst !== undefined) g.scoreAgainst = parseScore(b.scoreAgainst);
    if (g.scoreFor == null || g.scoreAgainst == null) throw bad('Saisissez les deux scores.');
    const changed = before.sf !== g.scoreFor || before.sa !== g.scoreAgainst || before.st !== g.status;
    g.verified = b.verified !== undefined ? !!b.verified : (changed ? true : !!g.verified);
    if (changed || b.verified !== undefined) g.source = 'admin';
  }
  if (newOpponent) { const o = ensureOpponent(d, newOpponent, () => 'o' + uid()); g.opponent = o.name; g.opponentId = o.id; }
  g.updatedAt = new Date().toISOString();
  return g;
}
const findGame = (req) => {
  const g = db().games.find(x => x.id === req.params.id);
  if (!g) throw fail(404, 'Match introuvable.');
  ensureTeam(req, g.teamId);
  return g;
};
app.post('/api/admin/games', (req, res) => {
  const g = gameFields(req, { id: 'g' + uid(), status: 'upcoming', location: '', tournament: '', venueId: '', opponentId: '', scoreFor: null, scoreAgainst: null, verified: false, source: 'admin' });
  db().games.push(g); commit(); res.status(201).json(g);
});
app.put('/api/admin/games/:id', (req, res) => { const g = findGame(req); gameFields(req, g); commit(); res.json(g); });
app.post('/api/admin/games/:id/verify', (req, res) => {
  const g = findGame(req);
  if (g.status === 'upcoming') throw bad('Un match à venir n\u2019a pas de score à vérifier.');
  Object.assign(g, { verified: true, source: 'admin', updatedAt: new Date().toISOString() });
  commit(); res.json(g);
});
app.delete('/api/admin/games/:id', (req, res) => {
  const g = findGame(req);
  db().games = db().games.filter(x => x.id !== g.id);
  commit(); res.json({ ok: true });
});

// Feuille de match : composition, événements, notes (saisie réservée aux admins)
app.put('/api/admin/games/:id/sheet', (req, res) => {
  const g = findGame(req), d = db(), b = req.body || {};
  const ids = new Set(d.players.filter(p => p.teamId === g.teamId).map(p => p.id));
  const lineup = [...new Set(Array.isArray(b.lineup) ? b.lineup : [])].filter(i => ids.has(i));
  const events = (Array.isArray(b.events) ? b.events : []).slice(0, 80).map(e => {
    const type = ['goal', 'yellow', 'red', 'note'].includes(e.type) ? e.type : null;
    if (!type) throw bad('Type d\u2019événement invalide.');
    const m = e.minute === '' || e.minute == null ? null : Number(e.minute);
    if (m !== null && (!Number.isInteger(m) || m < 0 || m > 150)) throw bad('La minute doit être un entier entre 0 et 150.');
    return { minute: m, type, side: e.side === 'against' ? 'against' : 'for', playerId: ids.has(e.playerId) ? e.playerId : null, label: clean(e.label, 60) };
  });
  g.sheet = { lineup, events, notes: clean(b.notes, 1000) };
  g.updatedAt = new Date().toISOString();
  commit(); res.json(g);
});

/* ---------- Calendrier ICS importé (ex. TeamLinkt) ---------- */
const isPrivateIP = ip => {
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); return l === '::1' || l === '::' || /^f[cd]/.test(l) || l.startsWith('fe80') || (l.startsWith('::ffff:') && isPrivateIP(l.slice(7))); }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};
async function fetchICS(url) {
  let u = new URL(String(url).replace(/^webcal:/i, 'https:'));
  for (let hop = 0; hop < 4; hop++) {
    if (!/^https?:$/.test(u.protocol)) throw bad('Lien de calendrier invalide.');
    if (!process.env.ALLOW_PRIVATE_ICS) {
      const { address } = await dns.promises.lookup(u.hostname).catch(() => { throw bad('Nom de domaine introuvable.'); });
      if (isPrivateIP(address)) throw bad('Ce lien pointe vers une adresse du réseau local : non autorisé.');
    }
    let r;
    try { r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { Accept: 'text/calendar,*/*' } }); }
    catch (e) { throw bad('Impossible de joindre le calendrier (' + (e.cause && e.cause.code ? e.cause.code : e.name) + ').'); }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u); continue; }
    if (!r.ok) throw bad(`Le serveur du calendrier a répondu ${r.status}.`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) throw bad('Calendrier trop volumineux (2 Mo maximum).');
    return buf.toString('utf8');
  }
  throw bad('Trop de redirections.');
}

function applyICS(team, text) {
  if (!/BEGIN:VCALENDAR/i.test(text)) throw bad('Ce contenu n\u2019est pas un calendrier iCalendar valide.');
  const events = parseICS(text, APP_TZ).slice(0, 500);
  if (!events.length) throw bad('Aucun événement trouvé dans ce calendrier.');
  const d = db();
  const res = { added: 0, updated: 0, removed: 0, skipped: 0 };
  const seen = new Set();
  const own = () => d.games.filter(g => g.teamId === team.id);
  // Lieu de la banque : nom identique, sinon le nom d'un lieu (4 caractères et plus) contenu dans l'adresse du calendrier
  const venueFor = loc => {
    const n = norm(loc); if (!n) return '';
    const exact = d.venues.find(x => norm(x.name) === n);
    if (exact) return exact.id;
    const part = d.venues.filter(x => { const m = norm(x.name); return m.length >= 4 && (' ' + n + ' ').includes(' ' + m + ' '); }).sort((a, b) => b.name.length - a.name.length)[0];
    return part ? part.id : '';
  };
  for (const ev of events) {
    if (!ev.uid) { res.skipped++; continue; }
    seen.add(ev.uid);
    const existing = own().find(g => g.externalUid === ev.uid);
    if (ev.cancelled) {
      if (existing && existing.status === 'upcoming') { d.games = d.games.filter(g => g.id !== existing.id); res.removed++; }
      continue;
    }
    const rawOpp = clean(deriveOpponent(ev.summary, team.name), 100) || PLACEHOLDER;
    const bankOpp = ensureOpponent(d, rawOpp, () => 'o' + uid()); // adversaire ajouté automatiquement à la banque
    const opponent = bankOpp ? bankOpp.name : rawOpp, opponentId = bankOpp ? bankOpp.id : '';
    const location = clean(ev.location, 120);
    // Rapproche un match saisi à la main (même date, heure et adversaire) pour éviter un doublon
    const match = existing || own().find(g => !g.externalUid && g.date === ev.date && g.time === ev.time && norm(g.opponent) === norm(opponent));
    if (match) {
      const changed = match.date !== ev.date || match.time !== ev.time || match.opponent !== opponent || (match.opponentId || '') !== opponentId || (location && match.location !== location) || match.externalUid !== ev.uid;
      Object.assign(match, { date: ev.date, time: ev.time, opponent, opponentId, externalUid: ev.uid });
      if (location) { match.location = location; if (!match.venueId) match.venueId = venueFor(location); }
      if (changed) { match.updatedAt = new Date().toISOString(); res.updated++; }
    } else {
      d.games.push({ id: 'g' + uid(), teamId: team.id, date: ev.date, time: ev.time, opponent, location, tournament: '', venueId: venueFor(location), opponentId, status: 'upcoming', scoreFor: null, scoreAgainst: null, verified: false, source: 'ics', externalUid: ev.uid, updatedAt: new Date().toISOString() });
      res.added++;
    }
  }
  // Miroir du calendrier : on retire les matchs importés, encore « à venir », qui ont disparu du fichier
  for (const g of own()) {
    if (g.externalUid && !seen.has(g.externalUid) && g.status === 'upcoming') { d.games = d.games.filter(x => x.id !== g.id); res.removed++; }
  }
  return res;
}
const summarize = r => `${r.added} ajouté(s), ${r.updated} mis à jour, ${r.removed} retiré(s)`;

app.post('/api/admin/teams/:id/ics', limit('ics', 10, 60000), ah(async (req, res) => {
  const team = db().teams.find(t => t.id === req.params.id);
  if (!team) throw fail(404, 'Équipe introuvable.');
  ensureTeam(req, team.id);
  const { content, url, remember } = req.body || {};
  let text;
  if (url) {
    const clean_ = icsUrlField(url);
    text = await fetchICS(clean_);
    if (remember) team.icsUrl = clean_;
  } else if (typeof content === 'string' && content.length) text = content.slice(0, 2 * 1024 * 1024);
  else throw bad('Fournissez un fichier .ics ou un lien de calendrier.');
  const r = applyICS(team, text);
  if (team.icsUrl && url) team.icsSync = { at: new Date().toISOString(), ok: true, message: summarize(r) };
  commit(); res.json({ ...r, message: summarize(r) });
}));

async function syncTeam(team) {
  try {
    const r = applyICS(team, await fetchICS(team.icsUrl));
    team.icsSync = { at: new Date().toISOString(), ok: true, message: summarize(r) };
    return r;
  } catch (e) {
    team.icsSync = { at: new Date().toISOString(), ok: false, message: e.message };
    throw e;
  } finally { commit(); }
}
app.post('/api/admin/teams/:id/ics/sync', limit('ics', 10, 60000), ah(async (req, res) => {
  const team = db().teams.find(t => t.id === req.params.id);
  if (!team) throw fail(404, 'Équipe introuvable.');
  ensureTeam(req, team.id);
  if (!team.icsUrl) throw bad('Aucun lien de calendrier mémorisé pour cette équipe.');
  const r = await syncTeam(team);
  res.json({ ...r, message: summarize(r) });
}));
async function syncAll() {
  for (const t of db().teams.filter(x => x.icsUrl)) { try { await syncTeam(t); } catch (e) { console.warn(`[ICS] ${t.name} : ${e.message}`); } }
}
if (ICS_SYNC_HOURS > 0) {
  setInterval(syncAll, ICS_SYNC_HOURS * 3600 * 1000).unref();
  setTimeout(syncAll, 20000).unref(); // premier passage peu après le démarrage
}

/* ---------- Administrateurs ---------- */
const userOut = u => ({ id: u.id, username: u.username, name: u.name, email: u.email || '', all: !!u.all, teamIds: u.teamIds || [], oidc: !!u.oidcSub });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const manageable = (req, u) => req.user.all || (!u.all && (u.teamIds || []).length > 0 && u.teamIds.every(t => (req.user.teamIds || []).includes(t)));

function userFields(req, u, creating) {
  const b = req.body, d = db();
  if (creating) {
    const name = clean(b.username, 32).toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(name)) throw bad('Identifiant : 3 à 32 caractères (lettres, chiffres, . _ -).');
    if (name === 'admin' || d.users.some(x => x.username === name)) throw bad('Cet identifiant est déjà utilisé.');
    u.username = name;
  }
  if (b.name !== undefined) u.name = clean(b.name, 60);
  if (!u.name) u.name = u.username;
  if (b.email !== undefined) {
    const e = clean(b.email, 120).toLowerCase();
    if (e && !EMAIL_RE.test(e)) throw bad('Adresse courriel invalide.');
    if (e && (e === ADMIN_EMAIL || d.users.some(x => x.id !== u.id && x.email === e))) throw bad('Ce courriel est déjà utilisé par un autre compte.');
    u.email = e;
  }
  if (b.password) {
    if (String(b.password).length < 8) throw bad('Le mot de passe doit contenir au moins 8 caractères.');
    u.passwordHash = hashPassword(b.password);
  } else if (creating) throw bad('Le mot de passe est requis.');
  if (b.scope !== undefined) {
    if (req.user.id === u.id && !creating) throw bad('Vous ne pouvez pas modifier votre propre portée.');
    if (b.scope === 'all') { ensureAll(req); u.all = true; u.teamIds = []; }
    else {
      const ids = [...new Set(Array.isArray(b.teamIds) ? b.teamIds : [])];
      if (!ids.length) throw bad('Choisissez au moins une équipe.');
      for (const id of ids) { if (!d.teams.some(t => t.id === id)) throw bad('Équipe invalide.'); ensureTeam(req, id); }
      u.all = false; u.teamIds = ids;
    }
  }
  return u;
}
app.get('/api/admin/users', (req, res) => {
  const list = db().users.filter(u => manageable(req, u) || u.id === req.user.id).map(userOut);
  res.json(req.user.all ? [{ ...userOut(ROOT), root: true }, ...list] : list);
});
app.post('/api/admin/users', (req, res) => {
  if (req.body.scope === undefined) throw bad('Choisissez la portée du compte.');
  const u = userFields(req, { id: 'u' + uid(), email: '', all: false, teamIds: [] }, true);
  db().users.push(u); commit(); res.status(201).json(userOut(u));
});
app.put('/api/admin/users/:id', (req, res) => {
  const u = db().users.find(x => x.id === req.params.id);
  if (!u || (!manageable(req, u) && u.id !== req.user.id)) throw fail(404, 'Compte introuvable.');
  userFields(req, u, false); dropSessions(u.id); commit(); res.json(userOut(u));
});
app.delete('/api/admin/users/:id', (req, res) => {
  const u = db().users.find(x => x.id === req.params.id);
  if (!u || !manageable(req, u)) throw fail(404, 'Compte introuvable.');
  if (u.id === req.user.id) throw bad('Vous ne pouvez pas supprimer votre propre compte.');
  db().users = db().users.filter(x => x.id !== u.id); dropSessions(u.id); commit(); res.json({ ok: true });
});

/* ---------- Demandes d'accès (connexion OIDC) ---------- */
// Tant qu'une demande n'est pas acceptée, la personne ne peut pas se connecter à l'administration.
// Un admin général choisit n'importe quelle portée ; un admin d'équipe ne donne accès qu'à ses propres équipes.
const reqOut = r => ({ id: r.id, name: r.name, email: r.email, status: r.status, createdAt: r.createdAt, decidedAt: r.decidedAt, decidedBy: r.decidedBy });
const findRequest = req => { const r = db().accessRequests.find(x => x.id === req.params.id); if (!r) throw fail(404, 'Demande introuvable.'); return r; };
app.get('/api/admin/access-requests', (req, res) => res.json(db().accessRequests.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(reqOut)));
app.post('/api/admin/access-requests/:id/approve', (req, res) => {
  const d = db(), r = findRequest(req), b = req.body || {};
  let all = false, teamIds = [];
  if (b.scope === 'all') { ensureAll(req); all = true; }
  else {
    teamIds = [...new Set(Array.isArray(b.teamIds) ? b.teamIds : [])];
    if (!teamIds.length) throw bad('Choisissez au moins une équipe.');
    for (const id of teamIds) { if (!d.teams.some(t => t.id === id)) throw bad('Équipe invalide.'); ensureTeam(req, id); }
  }
  if (d.users.some(u => u.oidcSub === r.sub)) throw bad('Cette personne a déjà un compte.');
  if (r.email && (r.email === ADMIN_EMAIL || d.users.some(u => u.email === r.email))) throw bad('Ce courriel est déjà utilisé par un autre compte administrateur : supprimez cette demande ou modifiez l\u2019autre compte.');
  const base = (r.email.split('@')[0] || r.name || 'oidc').toLowerCase().replace(/[^a-z0-9._-]+/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, 24);
  let username = base.length >= 3 ? base : 'oidc.' + (base || uid());
  while (username === 'admin' || d.users.some(u => u.username === username)) username = (base.length >= 3 ? base : 'oidc').slice(0, 24) + '.' + uid().slice(0, 4);
  const u = { id: 'u' + uid(), username, name: r.name || username, email: r.email, passwordHash: '', oidcSub: r.sub, all, teamIds };
  d.users.push(u);
  d.accessRequests = d.accessRequests.filter(x => x.id !== r.id);
  commit(); res.status(201).json(userOut(u));
});
app.post('/api/admin/access-requests/:id/reject', (req, res) => {
  const r = findRequest(req);
  Object.assign(r, { status: 'rejected', decidedAt: new Date().toISOString(), decidedBy: req.user.name });
  commit(); res.json(reqOut(r));
});
app.delete('/api/admin/access-requests/:id', (req, res) => { // la personne pourra refaire une demande
  const r = findRequest(req);
  db().accessRequests = db().accessRequests.filter(x => x.id !== r.id);
  commit(); res.json({ ok: true });
});

/* ---------- Banque d'adresses (lieux) ---------- */
const VENUE_TYPES = ['school', 'gym', 'arena', 'community', 'other'];
function venueFields(req, v) {
  const b = req.body, d = db();
  if (b.name !== undefined) v.name = clean(b.name, 120);
  if (b.type !== undefined) { if (!VENUE_TYPES.includes(b.type)) throw bad('Type de lieu invalide.'); v.type = b.type; }
  if (b.schoolId !== undefined) { if (b.schoolId && !d.schools.some(s => s.id === b.schoolId)) throw bad('École invalide.'); v.schoolId = b.schoolId || ''; }
  for (const [k, max] of [['street', 120], ['city', 80], ['province', 40], ['postal', 12], ['country', 40], ['phone', 30], ['notes', 300]]) if (b[k] !== undefined) v[k] = clean(b[k], max);
  if (!v.name || !v.street || !v.city) throw bad('Le nom, la rue et la ville sont requis (adresse complète).');
  return v;
}
app.post('/api/admin/venues', (req, res) => {
  const v = venueFields(req, { id: 'v' + uid(), type: 'other', schoolId: '', street: '', city: '', province: 'QC', postal: '', country: 'Canada', phone: '', notes: '' });
  db().venues.push(v); commit(); res.status(201).json(v);
});
app.put('/api/admin/venues/:id', (req, res) => {
  const v = db().venues.find(x => x.id === req.params.id);
  if (!v) throw fail(404, 'Lieu introuvable.');
  venueFields(req, v); commit(); res.json(v);
});
app.delete('/api/admin/venues/:id', (req, res) => {
  ensureAll(req);
  const d = db();
  if (!d.venues.some(x => x.id === req.params.id)) throw fail(404, 'Lieu introuvable.');
  d.venues = d.venues.filter(v => v.id !== req.params.id);
  d.games.forEach(g => { if (g.venueId === req.params.id) g.venueId = ''; }); // le texte du lieu est conservé
  commit(); res.json({ ok: true });
});

/* ---------- Banque d'adversaires (universelle) ---------- */
// Tout administrateur (général ou d'équipe) peut ajouter un adversaire et l'utiliser dans ses matchs.
// Modifier ou supprimer un adversaire touche les matchs de toutes les équipes : réservé aux administrateurs généraux.
function opponentFields(req, o) {
  const b = req.body, d = db();
  if (b.name !== undefined) o.name = clean(b.name, 100);
  if (b.city !== undefined) o.city = clean(b.city, 80);
  if (b.notes !== undefined) o.notes = clean(b.notes, 300);
  if (!o.name) throw bad('Le nom de l\u2019adversaire est requis.');
  if (d.opponents.some(x => x.id !== o.id && norm(x.name) === norm(o.name))) throw bad('Cet adversaire existe déjà dans la banque.');
  return o;
}
app.post('/api/admin/opponents', (req, res) => {
  const d = db(), name = clean((req.body || {}).name, 100);
  const existing = name && d.opponents.find(x => norm(x.name) === norm(name));
  if (existing) return res.json(existing); // déjà dans la banque : on le réutilise
  const o = opponentFields(req, { id: 'o' + uid(), name: '', city: '', notes: '' });
  d.opponents.push(o); commit(); res.status(201).json(o);
});
app.put('/api/admin/opponents/:id', (req, res) => {
  ensureAll(req);
  const d = db(), o = d.opponents.find(x => x.id === req.params.id);
  if (!o) throw fail(404, 'Adversaire introuvable.');
  opponentFields(req, o);
  d.games.forEach(g => { if (g.opponentId === o.id) g.opponent = o.name; }); // le nom se met à jour partout
  commit(); res.json(o);
});
app.delete('/api/admin/opponents/:id', (req, res) => {
  ensureAll(req);
  const d = db();
  if (!d.opponents.some(x => x.id === req.params.id)) throw fail(404, 'Adversaire introuvable.');
  d.opponents = d.opponents.filter(x => x.id !== req.params.id);
  d.games.forEach(g => { if (g.opponentId === req.params.id) g.opponentId = ''; }); // le nom reste sur les matchs
  commit(); res.json({ ok: true });
});

/* ---------- Sauvegarde / import d'une base (autre version) ---------- */
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
app.get('/api/admin/export', (req, res) => {
  ensureAll(req);
  const d = db();
  const { stats, ...data } = d;
  const out = { format: 'futstat-backup', schemaVersion: CURRENT, exportedAt: new Date().toISOString(), app: PKG.version, db: data };
  if (req.query.images === '1') {
    out.uploads = {};
    const urls = [...d.schools.map(s => s.logo), ...d.teams.flatMap(t => [t.logo, t.photo])].filter(u => u && IMG_RE.test(u));
    for (const u of new Set(urls)) { try { const name = path.basename(u); out.uploads[name] = `data:${MIME[name.split('.').pop()]};base64,` + fs.readFileSync(uploadPath(u)).toString('base64'); } catch (e) { /* fichier absent */ } }
  }
  res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="futstat-sauvegarde-${new Date().toISOString().slice(0, 10)}.json"` });
  res.send(JSON.stringify(out));
});

app.post('/api/admin/import', jsonBig, (req, res) => {
  ensureAll(req);
  const { payload, mode, dryRun, includeUsers } = req.body || {};
  if (!payload || typeof payload !== 'object') throw bad('Fichier vide ou illisible.');
  if (mode !== 'replace' && mode !== 'merge') throw bad('Choisissez « Remplacer » ou « Fusionner ».');
  // Images embarquées dans la sauvegarde
  const images = {};
  for (const [name, data] of Object.entries(payload.uploads || {})) {
    const m = /^[a-f0-9]{16}\.(png|jpg|webp)$/.test(name) && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(data));
    if (!m) continue;
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length <= 1.5 * 1024 * 1024 && sniff(buf)) images['/uploads/' + name] = buf;
  }
  const inc = migrate(payload, { imageExists: u => !!images[u] || fs.existsSync(uploadPath(u)) });
  const cur = db();
  let result, counts;
  if (mode === 'replace') {
    const n = inc.db;
    if (!includeUsers) { n.users = cur.users.map(u => ({ ...u, teamIds: (u.teamIds || []).filter(id => n.teams.some(t => t.id === id)) })); n.accessRequests = cur.accessRequests; }
    counts = { schools: n.schools.length, teams: n.teams.length, venues: n.venues.length, opponents: n.opponents.length, players: n.players.length, games: n.games.length, users: n.users.length };
    result = n;
  } else {
    result = structuredClone(cur);
    counts = mergeInto(result, inc.db);
  }
  const info = { mode, fromVersion: inc.fromVersion, toVersion: CURRENT, counts, warnings: inc.warnings, images: Object.keys(images).length };
  if (dryRun) return res.json({ ...info, dryRun: true });
  const backup = store.backup();
  fs.mkdirSync(store.UPLOAD_DIR, { recursive: true });
  for (const [u, buf] of Object.entries(images)) { const f = uploadPath(u); if (!fs.existsSync(f)) fs.writeFileSync(f, buf); }
  store.replace(result); broadcast();
  res.json({ ...info, backup });
});

// Recalcul immédiat de toutes les statistiques
app.post('/api/admin/recalculate', (req, res) => {
  ensureAll(req);
  const stats = store.recalc(); store.save(); broadcast();
  res.json({ ok: true, stats });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Route introuvable.' }));

/* ---------- Pages statiques ---------- */
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res, p) => { if (/sw\.js$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); } }));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON invalide.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Fichier trop volumineux.' });
  if (!err.status || err.status >= 500) { console.error(err); return res.status(500).json({ error: 'Erreur serveur.' }); }
  res.status(err.status).json({ error: err.message });
});

store.load();
app.listen(PORT, () => console.log(`FutStat prêt sur http://localhost:${PORT}  (admin : /admin)`));
