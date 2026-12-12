// Run: node --test server/tests/portalHold.test.js   (fake database, fake portal)
import test from 'node:test';
import assert from 'node:assert/strict';
import { findHolds, looseName, runPortalHold } from '../services/portalHold.js';

const PROTECT = [
  { name: 'Radley Staffing', why: 'open deal', names: ['Radley Staffing', 'Radley Group'], domains: ['radleystaffing.com', 'gmail.com'] },
  { name: 'McDonald Wholesale', why: 'customer', names: ['McDonald Wholesale'], domains: [] },
  { name: 'Krevolin & Horst', why: 'customer', names: ['Krevolin & Horst'], domains: [] },
];
const P = [
  { id: 1, company: 'Some Other Name', email: 'ann@radleystaffing.com' },     // open deal, by domain
  { id: 2, company: 'The Radley Group, LLC', email: 'bo@rg.example' },        // open deal, other name, LLC + The
  { id: 3, company: 'Krevolin and Horst', email: 'cy@kh.example' },           // customer, & vs and
  { id: 4, company: 'Radley', email: 'dee@gmail.com' },                       // gmail never matches, "Radley" alone is not the name
  { id: 5, company: 'McDonald Wholesale Distributors', email: 'ed@mcd.example' },   // a longer, different name
  { id: 6, company: 'Some IT Shop', email: 'Fay@AtomicData.com' },             // Atomic Data, always
];

test('matches by email domain or any of its names; never by gmail; no partial names', () => {
  assert.equal(looseName('The Radley Group, LLC'), 'radleygroup');
  const h = findHolds(P, PROTECT);
  assert.deepEqual(h.map(x => [x.prospect.id, x.account, x.by]),
    [[1, 'Radley Staffing', 'email domain'], [2, 'Radley Staffing', 'company name'], [3, 'Krevolin & Horst', 'company name']]);
});

function fakeDb(seen = {}, dnc = []) {
  const log = [];
  return { log, async execute(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim(); log.push([s, args]);
    if (/FROM prospects p/.test(s)) return [P];
    if (/SELECT stopped FROM portal_holds/.test(s)) return [[seen[args[0]]].filter(Boolean)];
    if (/SELECT id FROM exclusion_list/.test(s)) return [dnc.includes(args[0]) ? [{ id: 9 }] : []];
    return [{ affectedRows: 1 }];
  } };
}
const ask = async () => ({ ok: true, protect: PROTECT });
const ran = (db, re) => db.log.filter(([s]) => re.test(s));

test('customers + Atomic Data: stopped, disqualified, Do Not Contact; open deals only listed', async () => {
  const db = fakeDb({}, ['cy@kh.example']);
  const r = await runPortalHold(db, { env: {}, ask });
  assert.deepEqual(r, { mode: 'report', found: 4, fresh: 4 });
  assert.deepEqual(ran(db, /^UPDATE prospects SET status='disqualified'/).map(x => x[1][0]), [3, 6]);
  assert.deepEqual(ran(db, /^UPDATE prospect_sequence_enrollment/).map(x => x[1][0]), [3, 6]);
  const ins = ran(db, /^INSERT INTO exclusion_list/).map(x => x[1]);
  assert.deepEqual(ins, [['fay@atomicdata.com', 'Atomic Data', 'partner company']]);   // cy already on the list
});

test('PORTAL_HOLD=on also stops open deals, without Do Not Contact', async () => {
  const db = fakeDb({ 3: { stopped: 1 }, 6: { stopped: 1 } });
  const r = await runPortalHold(db, { env: { PORTAL_HOLD: 'on' }, ask });
  assert.equal(r.fresh, 2);
  assert.deepEqual(ran(db, /^UPDATE prospect_sequence_enrollment/).map(x => x[1][0]), [1, 2]);
  assert.equal(ran(db, /exclusion_list|UPDATE prospects/).length, 0);
});

test('each person once; a reported open deal is not reported again', async () => {
  const db = fakeDb({ 1: { stopped: 0 }, 2: { stopped: 0 }, 3: { stopped: 1 }, 6: { stopped: 1 } });
  assert.equal((await runPortalHold(db, { env: {}, ask })).fresh, 0);
  assert.equal(ran(db, /^UPDATE|^INSERT/).length, 0);
});

test('off, or the portal silent: does nothing', async () => {
  assert.deepEqual(await runPortalHold(fakeDb(), { env: { PORTAL_HOLD: 'off' }, ask }), { mode: 'off', found: 0 });
  const db = fakeDb();
  assert.equal((await runPortalHold(db, { env: {}, ask: async () => null })).error, 'portal did not answer');
  assert.equal(db.log.length, 0);
});
