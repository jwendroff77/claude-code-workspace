// One-time catch-up: file the replies that came in BEFORE the portal hookup into Accounts > Prospects.
// Same rules as the live hookup (services/portalPush.js).  A follow-up date that has already gone by is left
// blank (the account shows in Prospects with no date) instead of piling up as overdue.
//
//   node server/scripts/portal-catchup.js --list out.csv     preview only: writes the list, sends nothing
//   node server/scripts/portal-catchup.js --send             sends them, oldest first (needs PORTAL_PUSH_URL + PORTAL_PUSH_KEY)
//
// Database: CATCHUP_DB_URL (mysql://...), read with timezone Z so times match Railway's.  Reads only; the
// portal files each reply once, so running --send twice does no harm.
import fs from 'fs';
import mysql from 'mysql2/promise';
import { buildPortalReply, pushReplyToPortal, INTERESTED } from '../services/portalPush.js';

const args = process.argv.slice(2);
const listTo = args.includes('--list') ? args[args.indexOf('--list') + 1] : '';
const send = args.includes('--send');
if (!listTo && !send) { console.log('Use --list <file.csv> or --send'); process.exit(1); }
if (!process.env.CATCHUP_DB_URL) { console.log('Set CATCHUP_DB_URL'); process.exit(1); }

const db = await mysql.createConnection({ uri: process.env.CATCHUP_DB_URL, timezone: 'Z' });
const ph = INTERESTED.map(() => '?').join(',');
const [rows] = await db.execute(
  `SELECT r.id FROM received_emails r JOIN prospects p ON p.id = r.prospect_id
   WHERE (r.sentiment IN (${ph}) OR p.status = 'engaged') AND r.sentiment <> 'ooo'
     AND p.status NOT IN ('unsubscribed','bounced','disqualified')
   ORDER BY r.received_at, r.id`, INTERESTED);

const out = [];
for (const { id } of rows) {
  const b = await buildPortalReply(db, id, { pastOk: false });
  if (b) out.push(b);
}
console.log(`${out.length} replies from ${new Set(out.map(b => b.company.toLowerCase())).size} companies`);

if (listTo) {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['received_at', 'company', 'name', 'title', 'email', 'agent', 'partner', 'kind', 'follow_up', 'said'];
  fs.writeFileSync(listTo, '﻿' + [head.join(','), ...out.map(b => head.map(h => q(h === 'said' ? b.said.slice(0, 300) : b[h])).join(','))].join('\r\n'));
  console.log(`List written to ${listTo}`);
}
if (send) {
  let ok = 0, failed = 0;
  for (const b of out) {
    try { const r = await pushReplyToPortal(db, b.reply_id, { pastOk: false }); console.log(`${b.received_at}  ${b.company}  ${r}`); ok++; }
    catch (e) { console.log(`${b.received_at}  ${b.company}  FAILED ${e.message}`); failed++; }
  }
  console.log(`Done: ${ok} sent, ${failed} failed`);
}
await db.end();
