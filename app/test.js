'use strict';
// Tests rapides de la logique métier (sans dépendance) : node test.js
const assert = require('assert');
const { computeTeam, recalcAll } = require('./lib/stats');
const { buildICS, fold } = require('./lib/ics');
const seed = require('./lib/seed');

const db = seed(); recalcAll(db);
const s1 = db.stats.t1;
// t1 : final 4-2 (V, vérifié), final 3-1 (V, non vérifié), live 2-2 (ignoré), à venir
assert.deepStrictEqual([s1.mj, s1.v, s1.n, s1.d, s1.bp, s1.bc, s1.pts], [2, 2, 0, 0, 7, 3, 6]);
assert.strictEqual(s1.nonVerifies, 1); assert.strictEqual(s1.enDirect, 1);
const s2 = db.stats.t2; // 2-3 (D) + 0-0 (N)
assert.deepStrictEqual([s2.mj, s2.v, s2.n, s2.d, s2.pts], [2, 0, 1, 1, 1]);
assert.strictEqual(db.stats.t3.pts, 3); // 5-0 (V) puis 2-4 (D) => 3 pts
assert.deepStrictEqual(computeTeam([]), { mj: 0, v: 0, n: 0, d: 0, bp: 0, bc: 0, diff: 0, pts: 0, nonVerifies: 0, enDirect: 0 });

const ics = buildICS(db.teams[0], db.schools[0], db.games.filter(g => g.teamId === 't1'));
assert(ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
assert.strictEqual((ics.match(/BEGIN:VEVENT/g) || []).length, 4);
assert(/DTSTART:\d{8}T\d{6}\r\n/.test(ics) && /DTEND:\d{8}T\d{6}\r\n/.test(ics));
for (const line of ics.split('\r\n')) assert(Buffer.byteLength(line) <= 75, 'ligne trop longue : ' + line);
assert(fold('é'.repeat(100)).split('\r\n').every(l => Buffer.byteLength(l) <= 75));
console.log('OK — stats, .ics et données de test validés');

// --- Import ICS (TeamLinkt) et mots de passe ---
const { parseICS, deriveOpponent } = require('./lib/icsparse');
const { hashPassword, verifyPassword } = require('./lib/auth');
const sample = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a1\r\nDTSTART:20261210T230000Z\r\nSUMMARY:Pionniers Cadets vs. Collège Saint-Laurent\r\nLOCATION:Gym\\, Laval\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:a2\r\nDTSTART;TZID=America/Toronto:20261212T180000\r\nSUMMARY:Game: Académie Du Fleuve @ Pionniers Cadets\r\nSTATUS:CANCELLED\r\nEND:VEVENT\r\nEND:VCALENDAR';
const evs = parseICS(sample, 'America/Toronto');
assert.strictEqual(evs.length, 2);
assert.deepStrictEqual([evs[0].date, evs[0].time, evs[0].location], ['2026-12-10', '18:00', 'Gym, Laval']); // 23:00Z = 18:00 à Toronto
assert.strictEqual(evs[1].cancelled, true);
assert.strictEqual(deriveOpponent(evs[0].summary, 'Pionniers Cadets'), 'Collège Saint-Laurent');
assert.strictEqual(deriveOpponent(evs[1].summary, 'Pionniers Cadets'), 'Académie Du Fleuve');
const h = hashPassword('secret123');
assert(verifyPassword('secret123', h) && !verifyPassword('autre', h));
console.log('OK — import ICS et mots de passe validés');

// --- Migration d'anciennes bases et fusion ---
const { migrate, mergeInto, CURRENT } = require('./lib/migrate');
const legacy = {
  schools: [{ id: '1', name: 'Ecole A' }],
  teams: [{ id: '10', schoolId: '1', name: 'Eq' }, { id: '11', schoolId: '99', name: 'Orpheline' }],
  players: [{ id: 'p', teamId: '10', name: 'Jo', jersey: '7' }, { id: 'q', teamId: 'zz', name: 'X', number: 1 }],
  games: [
    { id: 'g1', teamId: '10', date: '2026-10-01T00:00:00', time: '16:00:00', opponent: 'Y', status: 'finished', scoreFor: 3, scoreAgainst: 1 },
    { id: 'g2', teamId: '10', date: '2026-10-02', time: '16:00', opponent: 'Z', status: 'final' }
  ]
};
const m = migrate(legacy);
assert.strictEqual(m.fromVersion, 1);
assert.strictEqual(m.db.schemaVersion, CURRENT);
assert.deepStrictEqual([m.db.schools.length, m.db.teams.length, m.db.players.length, m.db.games.length, m.db.venues.length], [1, 1, 1, 2, 0]);
assert.deepStrictEqual(m.db.opponents.map(o => o.name).sort(), ['Y', 'Z']); // banque d'adversaires créée à partir des matchs
assert(m.db.games.every(g => g.opponentId && m.db.opponents.some(o => o.id === g.opponentId)));
assert.strictEqual(m.db.players[0].number, 7);
assert.deepStrictEqual([m.db.games[0].status, m.db.games[0].verified, m.db.games[0].time, m.db.games[0].date], ['final', true, '16:00', '2026-10-01']);
assert.strictEqual(m.db.games[1].status, 'upcoming');
assert(m.warnings.length >= 3);
assert.throws(() => migrate({ foo: 1 }), /pas une base de données FutStat/);
// Fusion : ré-importer la même base ne crée aucun doublon
const base = migrate(legacy).db;
const again = migrate(legacy).db;
const c = mergeInto(base, again);
assert.deepStrictEqual([c.schools.added, c.teams.added, c.players.added, c.games.added, c.opponents.added], [0, 0, 0, 0, 0]);
assert.strictEqual(base.opponents.length, 2);
assert.strictEqual(base.games.length, 2);
// La base de test actuelle se migre sans perte
const cur = require('./lib/seed')();
const mc = migrate(JSON.parse(JSON.stringify(cur)));
assert.strictEqual(mc.db.games.length, cur.games.length);
assert.strictEqual(mc.db.games[0].sheet.events.length, 7);
assert.strictEqual(mc.db.games.filter(g => g.venueId).length, 8);
assert.strictEqual(mc.db.opponents.length, 4); // Saint-Laurent, Du Fleuve, Notre-Dame, Pionniers Cadets
assert(mc.db.games.every(g => g.opponentId));
// Ancienne base v3 (sans banque d'adversaires) : migrée sans perte
const v3 = JSON.parse(JSON.stringify(cur)); v3.schemaVersion = 3; delete v3.opponents; v3.games.forEach(g => delete g.opponentId);
const m3 = migrate(v3);
assert.strictEqual(m3.fromVersion, 3); assert.strictEqual(m3.db.schemaVersion, CURRENT); assert.strictEqual(m3.db.opponents.length, 4);
console.log('OK — migration, fusion, lieux et adversaires validés');

// --- Passage automatique en direct ---
const { startLiveGames, nowMin, toMin } = require('./lib/autolive');
{
  const now = new Date('2027-01-15T23:20:00Z'); // 18 h 20 à Toronto (hiver : UTC-5)
  const mk = (id, date, time, status = 'upcoming', extra = {}) => ({ id, date, time, status, scoreFor: null, scoreAgainst: null, verified: false, source: 'admin', ...extra });
  const dbx = { games: [mk('a', '2027-01-15', '18:00'), mk('b', '2027-01-15', '18:30'), mk('c', '2027-01-15', '16:30'), mk('d', '2027-01-15', '18:10', 'upcoming', { noAutoLive: true }), mk('e', '2027-01-15', '18:00', 'final', { scoreFor: 1, scoreAgainst: 0, verified: true }), mk('f', '2026-11-01', '18:00')] };
  assert.strictEqual(startLiveGames(dbx, { tz: 'America/Toronto', windowMin: 90, now }), 1);
  const [a, b, c, d, e, f] = dbx.games;
  assert.deepStrictEqual([a.status, a.scoreFor, a.scoreAgainst, a.verified, a.source], ['live', 0, 0, false, 'auto']); // commencé à 18 h 00
  assert.strictEqual(b.status, 'upcoming');                  // 18 h 30 : pas encore
  assert.strictEqual(c.status, 'upcoming');                  // 16 h 30 : hors de la fenêtre de 90 min (un vieux match ne passe jamais en direct)
  assert.strictEqual(d.status, 'upcoming');                  // désactivé manuellement par un admin
  assert.strictEqual(e.status, 'final'); assert.strictEqual(f.status, 'upcoming');
  assert.strictEqual(startLiveGames(dbx, { tz: 'America/Toronto', windowMin: 90, now }), 0); // idempotent
  assert.strictEqual(startLiveGames({ games: [mk('x', '2027-01-15', '18:00')] }, { tz: 'America/Toronto', windowMin: 0, now }), 0); // désactivé
  assert.strictEqual(nowMin('America/Toronto', now), toMin('2027-01-15', '18:20'));
  // Le même instant en heure d'été (UTC-4) : 19 h 20 le 15 juillet
  assert.strictEqual(nowMin('America/Toronto', new Date('2027-07-15T23:20:00Z')), toMin('2027-07-15', '19:20'));
}
// Comptes OIDC et demandes d'accès : conservés par la migration, sans mot de passe
{
  const raw = JSON.parse(JSON.stringify(require('./lib/seed')()));
  raw.users = [{ id: 'u1', username: 'alice', name: 'Alice', email: 'alice@exemple.org', passwordHash: '', oidcSub: 'sub-alice', all: false, teamIds: ['t1'] }, { id: 'u2', username: 'sanscle', passwordHash: '' }];
  raw.accessRequests = [{ id: 'r1', sub: 'sub-bob', email: 'bob@exemple.org', name: 'Bob', status: 'rejected', createdAt: '2026-12-01T10:00:00Z', decidedAt: '2026-12-02T10:00:00Z', decidedBy: 'Admin' },
    { id: 'r2', sub: 'sub-alice', status: 'pending' }, { id: 'r3', sub: 'sub-eve', status: 'approved' }, { id: 'r4', sub: 'sub-bob', status: 'pending' }];
  const mo = migrate(raw);
  assert.deepStrictEqual(mo.db.users.map(u => [u.username, u.oidcSub, u.passwordHash]), [['alice', 'sub-alice', '']]);
  assert.deepStrictEqual(mo.db.accessRequests.map(r => [r.sub, r.status]), [['sub-bob', 'rejected']]); // ni doublon, ni compte déjà approuvé, ni statut inconnu
}
console.log('OK — passage automatique en direct et comptes OIDC validés');
