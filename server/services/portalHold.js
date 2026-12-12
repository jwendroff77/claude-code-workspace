// Never cold-email a company we already do business with (Jonathan, 29 Nov + 12 Dec 2026).
//
// Every 15 minutes the platform asks the portal for its customers and open deals (Accounts > Customers +
// Opportunities: every name it goes by and its people's email domains), adds Atomic Data, and looks for anyone
// from those companies who could still be emailed.
//
//   Customers and Atomic Data: cadence stopped, marked disqualified, email on Do Not Contact.
//   Open deals: listed in the Railway logs only ([Portal hold] would stop); PORTAL_HOLD=on also stops their cadence.
//   PORTAL_HOLD=off does nothing at all.
// Each person is handled once (portal_holds).
import { portalAsk } from './portalPush.js';

// Our referral partner: never prospect its people (12 Dec 2026).
export const ALWAYS = [{ name: 'Atomic Data', why: 'partner', names: ['Atomic Data', 'AtomicData'], domains: ['atomicdata.com'] }];
const BLOCK = ['customer', 'partner'];

// Shared, personal and our own mail domains never count as a company match.
const COMMON = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'aol.com', 'icloud.com', 'msn.com', 'live.com',
  'me.com', 'att.net', 'comcast.net', 'comcast.com', 'verizon.net', 'sbcglobal.net', 'bellsouth.net', 'charter.net', 'cox.net',
  'protonmail.com', '1cloudnow.com', '1cloudcommunications.com']);

const key = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
// Same as the portal's pinLoose: "The", "&"/"and", and Inc/LLC/Corp... at the end do not matter.
export function looseName(s) {
  let t = String(s || '').replace(/^\s*the\s+/i, '').replace(/\s*(&|\+|\band\b)\s*/gi, ' ');
  const cut = t.replace(/[\s,]+(incorporated|corporation|company|inc|llc|llp|pllc|ltd|corp|co|pc|pa)\.?\s*$/i, '');
  return key(cut) || key(t);
}

// [{prospect, account, why, by}] for prospects who belong to a protected company.
export function findHolds(prospects, protect) {
  const byName = new Map(), byDomain = new Map();
  for (const a of protect || []) {
    for (const n of [a.name, ...(a.names || [])]) { const k = looseName(n); if (k.length >= 3 && !byName.has(k)) byName.set(k, a); }
    for (const d of a.domains || []) { const x = String(d).toLowerCase(); if (x && !COMMON.has(x) && !byDomain.has(x)) byDomain.set(x, a); }
  }
  const out = [];
  for (const p of prospects) {
    const dom = String(p.email || '').toLowerCase().split('@')[1] || '';
    let a = dom && byDomain.get(dom), by = 'email domain';
    if (!a) { a = byName.get(looseName(p.company)); by = 'company name'; }
    if (a) out.push({ prospect: p, account: a.name, why: a.why, by });
  }
  return out;
}

async function table(db) {
  await db.execute(`CREATE TABLE IF NOT EXISTS portal_holds (prospect_id INT PRIMARY KEY, company VARCHAR(200), account VARCHAR(200),
    why VARCHAR(30), matched_by VARCHAR(30), stopped TINYINT NOT NULL DEFAULT 0, held_at DATETIME DEFAULT CURRENT_TIMESTAMP, INDEX(held_at))`);
}

export async function runPortalHold(db, { env = process.env, ask = portalAsk } = {}) {
  const mode = (env.PORTAL_HOLD || 'report').toLowerCase();
  if (mode === 'off') return { mode, found: 0 };
  const ans = await ask({ protect: 1 }, { env });
  if (!ans || !Array.isArray(ans.protect)) return { mode, found: 0, error: 'portal did not answer' };
  await table(db);
  // Everyone who could still be emailed: not already out (unsubscribed / bounced / disqualified); Won stays Won.
  const [prospects] = await db.execute(`
    SELECT p.id, p.company, p.email, p.first_name, p.last_name FROM prospects p
    WHERE p.status NOT IN ('unsubscribed','bounced','disqualified','won')`);
  const holds = findHolds(prospects, [...ALWAYS, ...ans.protect]);
  let fresh = 0;
  for (const h of holds) {
    const block = BLOCK.includes(h.why);
    const stop = block || mode === 'on';
    const [[seen]] = await db.execute('SELECT stopped FROM portal_holds WHERE prospect_id=?', [h.prospect.id]);
    if (seen && (seen.stopped || !stop)) continue;
    if (stop) {
      await db.execute(`UPDATE prospect_sequence_enrollment SET status='cancelled' WHERE prospect_id=? AND status IN ('active','paused')`, [h.prospect.id]);
      await db.execute(`UPDATE partner_enrollments SET status='cancelled', completed_at=NOW() WHERE prospect_id=? AND status IN ('active','waiting_partner','paused')`, [h.prospect.id]);
    }
    if (block) {
      await db.execute(`UPDATE prospects SET status='disqualified' WHERE id=?`, [h.prospect.id]);
      const email = String(h.prospect.email || '').toLowerCase();
      if (email) {
        const [[dnc]] = await db.execute('SELECT id FROM exclusion_list WHERE email=?', [email]);
        if (!dnc) await db.execute('INSERT INTO exclusion_list (email, company, reason, added_at) VALUES (?, ?, ?, NOW())',
          [email, h.account, h.why === 'partner' ? 'partner company' : 'portal customer']);
      }
    }
    await db.execute(`REPLACE INTO portal_holds (prospect_id, company, account, why, matched_by, stopped, held_at) VALUES (?,?,?,?,?,?,NOW())`,
      [h.prospect.id, h.prospect.company || '', h.account, h.why, h.by, stop ? 1 : 0]);
    console.log(`[Portal hold] ${block ? 'STOPPED + Do Not Contact' : stop ? 'STOPPED' : 'would stop'} ${h.prospect.email} (${h.prospect.company}): ${h.why} "${h.account}" by ${h.by}`);
    fresh++;
  }
  return { mode, found: holds.length, fresh };
}
