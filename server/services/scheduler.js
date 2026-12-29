import cron from 'node-cron';
import pool from '../db/connection.js';
import { sendEmail, getTodaySendCount } from './smtp.js';
import { sendMail, getInboxByConversation, getLastSentTo, replyToMessage } from './graph.js';
import { generatePersonalizedOpener } from './ai.js';
import { getABVariant, recordVariantSend } from '../routes/ab.js';
import { createLinkedInTask } from '../routes/tasks.js';
import { recalculateAllScores } from './scoring.js';
import { checkDomainHealth } from './domain.js';
import { countBusinessDays, pickFirstDuePerAgent } from './partnerCadenceDue.js';
import { runKaylaStep4Tick, runEngineWatchdog, PARTNER_DAILY_CAP, KAYLA_DAILY_CAP, MEGAN_DAILY_CAP, STEP1_DAILY, step1DailyLimit } from './kaylaStep4.js';
import { withOptOut } from './optOut.js';

// Only NeverBounce's own results count as checked.  Anything else (empty, or a label
// copied in from a list such as Apollo's "verified") gets a real check before step 1.
// 2026-10-07: a list loaded with Apollo "verified" skipped the check and bounced 4 of 35.
const NEVERBOUNCE_RESULTS = ['valid', 'catchall', 'unknown', 'invalid', 'disposable'];
function needsVerification(emailStatus) {
  return !NEVERBOUNCE_RESULTS.includes(emailStatus);
}

// Random delay between min and max milliseconds
function randomDelay(minMs, maxMs) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Check if current time is within agent's send window
function isInSendWindow(agent) {
  const now = new Date();
  const ct = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const hours = ct.getHours();
  const minutes = ct.getMinutes();
  const currentMinutes = hours * 60 + minutes;

  const [startH, startM] = (agent.send_window_start || '08:00:00').split(':').map(Number);
  const [endH, endM] = (agent.send_window_end || '17:00:00').split(':').map(Number);

  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM;

  return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
}

// Day of week in Central time (0=Sun..6=Sat).  The server clock is UTC, so new Date().getDay()
// could be a day off near midnight; no weekend sending (Jonathan 8 Dec 2026).
function ctDayIdx() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' })).getDay();
}

// Partner cadence window: 7:40am-4:55pm Central (Jonathan moved the start from 8:00 on 26 Oct 2026), DST-aware (Intl handles CDT/CST).
// Replaces a fixed UTC-5 offset that would have started sends at 7am CT after DST ends.
function inPartnerWindow() {
  const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const mins = ct.getHours() * 60 + ct.getMinutes();
  return mins >= 7 * 60 + 40 && mins < 16 * 60 + 55;
}

// Get minutes remaining in send window
function minutesLeftInWindow(agent) {
  const now = new Date();
  const ct = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const currentMinutes = ct.getHours() * 60 + ct.getMinutes();

  const [endH, endM] = (agent.send_window_end || '17:00:00').split(':').map(Number);
  const endMinutes = endH * 60 + endM;

  return Math.max(0, endMinutes - currentMinutes);
}

// Check if today is a sending day
function isSendingDay(agent) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const today = days[ctDayIdx()];
  const sendDays = (agent.send_days || 'Mon-Fri').split('-');

  if (sendDays.length === 2) {
    const startIdx = days.indexOf(sendDays[0]);
    const endIdx = days.indexOf(sendDays[1]);
    const todayIdx = days.indexOf(today);
    return todayIdx >= startIdx && todayIdx <= endIdx;
  }

  return sendDays.includes(today);
}

// Daily limit for an agent — no warmup ramp needed
// Domain is 22 months old, emails verified via NeverBounce, proper SPF/DKIM/DMARC,
// spaced sending (~13 min gaps), List-Unsubscribe headers, threaded conversations.
// This is normal business sending behavior.
function getEffectiveLimit(agent) {
  return agent.daily_send_limit;
}

// MySQL advisory lock to prevent multiple scheduler instances from running simultaneously.
// GET_LOCK returns 1 if acquired, 0 if timeout (another instance holds it).
// This works across separate Node processes and separate connection pools.
async function acquireSchedulerLock(connection, agentId) {
  const lockName = `scheduler_agent_${agentId}`;
  const [rows] = await connection.query(`SELECT GET_LOCK('${lockName}', 0) AS got_lock`);
  return rows[0].got_lock === 1;
}

async function releaseSchedulerLock(connection, agentId) {
  const lockName = `scheduler_agent_${agentId}`;
  await connection.query(`SELECT RELEASE_LOCK('${lockName}')`);
}

// Process send queue for a single agent — sends ONE email per tick
async function processAgentQueue(agent) {
  if (agent.status !== 'active' || agent.role === 'closer' || agent.role === 'manual') return 0;
  if (!isSendingDay(agent)) return 0;
  if (!isInSendWindow(agent)) return 0;

  // GLOBAL LOCK: Only one process can run the scheduler for this agent at a time
  // This prevents duplicate sends even if multiple server instances are running
  const lockConn = await pool.getConnection();
  const gotLock = await acquireSchedulerLock(lockConn, agent.id);
  if (!gotLock) {
    lockConn.release();
    console.log(`[Scheduler] ${agent.name}: another instance already processing - skipping`);
    return 0;
  }

  try {

  const effectiveLimit = getEffectiveLimit(agent);

  const sentToday = await getTodaySendCount(agent.id);
  if (sentToday >= effectiveLimit) { await releaseSchedulerLock(lockConn, agent.id); lockConn.release(); return 0; }

  const remaining = effectiveLimit - sentToday;
  const minsLeft = minutesLeftInWindow(agent);

  // Calculate ideal gap between emails for this agent
  // Example: 40 emails over 540 minutes = 1 email every 13.5 minutes
  const idealGapMinutes = minsLeft / Math.max(remaining, 1);

  // Only send if enough time has passed since last send
  // Check last sent timestamp for this agent
  const [lastSendRows] = await pool.execute(
    `SELECT sent_at FROM sent_emails WHERE agent_id = ? AND DATE(sent_at) = CURDATE()
     ORDER BY sent_at DESC LIMIT 1`,
    [agent.id]
  );

  if (lastSendRows.length > 0) {
    const lastSentAt = new Date(lastSendRows[0].sent_at);
    const minutesSinceLast = (Date.now() - lastSentAt.getTime()) / 60000;
    // Add some randomness: require at least 70-130% of the ideal gap
    const jitter = 0.7 + (Math.random() * 0.6); // 0.7 to 1.3
    const requiredGap = idealGapMinutes * jitter;

    if (minutesSinceLast < requiredGap) {
      return 0; // Not enough time has passed — skip this tick
    }
  }

  // Partner cadence priority: if this agent has partner sends due right now, skip drip this tick
  const [pendingPartner] = await pool.execute(
    `SELECT COUNT(*) as cnt
     FROM partner_enrollments pe
     JOIN partner_sequences ps ON ps.id = pe.sequence_id
     WHERE pe.agent_id = ?
     AND pe.status IN ('active', 'waiting_partner')
     AND ps.status = 'active'
     AND NOT EXISTS (
       SELECT 1 FROM sent_emails se
       WHERE se.prospect_id = pe.prospect_id AND se.agent_id = pe.agent_id AND DATE(se.sent_at) = CURDATE()
     )
     AND NOT EXISTS (
       SELECT 1 FROM partner_sequence_steps pss
       WHERE pss.sequence_id = pe.sequence_id AND pss.step_number = pe.current_step
         AND pss.step_type = 'agent_followup'
         AND (pe.partner_replied_at IS NULL OR DATEDIFF(NOW(), pe.partner_replied_at) < pss.delay_days)
     )
     -- Only count enrollments at a SENDABLE step. waiting_partner at step 2
     -- (partner_reply) sends nothing, but was counted as "pending" here and held
     -- the agent's drip EVERY tick — froze Megan's + Lauren's drips for weeks.
     AND EXISTS (
       SELECT 1 FROM partner_sequence_steps pss2
       WHERE pss2.sequence_id = pe.sequence_id AND pss2.step_number = pe.current_step
         AND pss2.step_type IN ('agent_send_cc', 'agent_followup')
     )`,
    [agent.id]
  );
  if (pendingPartner[0].cnt > 0) {
    console.log(`[Scheduler] ${agent.name}: ${pendingPartner[0].cnt} partner send(s) pending — holding drip this tick`);
    await releaseSchedulerLock(lockConn, agent.id);
    lockConn.release();
    return 0;
  }

  // Only send 1 email per tick per agent — true drip
  const maxThisTick = 1;

  // ATOMIC LOCK: Use a transaction with row-level locking to prevent race conditions
  // where multiple scheduler instances could grab the same enrollment.
  // SELECT FOR UPDATE locks the row, immediately mark it 'sending' so no other
  // process can pick it up, commit, then proceed.
  const connection = await pool.getConnection();
  let enrollments = [];
  try {
    await connection.beginTransaction();

    // Find and lock the next due enrollment for this agent
    // CRITICAL: Exclude prospects who already received ANY email today (prevents back-to-back steps)
    const [candidates] = await connection.query(
      `SELECT pse.id, pse.prospect_id, pse.sequence_id, pse.current_step,
              pse.conversation_id, pse.last_message_id,
              p.email, p.first_name, p.last_name, p.company, p.industry, p.email_status,
              p.source, p.signal_trigger_type, p.signal_headline
       FROM prospect_sequence_enrollment pse
       JOIN prospects p ON p.id = pse.prospect_id
       WHERE pse.agent_id = ${pool.escape(agent.id)} AND pse.status = 'active'
       AND DATE_ADD(pse.enrolled_at, INTERVAL (
         SELECT COALESCE(SUM(ss2.delay_days), 0)
         FROM sequence_steps ss2
         WHERE ss2.sequence_id = pse.sequence_id AND ss2.step_number <= pse.current_step
       ) DAY) <= NOW()
       AND NOT EXISTS (
         SELECT 1 FROM sent_emails se
         WHERE se.prospect_id = pse.prospect_id AND DATE(se.sent_at) = CURDATE()
       )
       -- Dead-status backstop: never drip to prospects that are out of play
       -- ('engaged' = a person is handling the conversation, Jonathan 2026-10-15)
       AND p.status NOT IN ('disqualified', 'unsubscribed', 'bounced', 'booked', 'handed_off', 'won', 'engaged')
       -- DUAL-TRACK GUARD: a prospect live in a partner cadence must never also
       -- receive drip sends (caused duplicate intros, e.g. Peabody 2026-07-08)
       AND NOT EXISTS (
         SELECT 1 FROM partner_enrollments pe2
         WHERE pe2.prospect_id = pse.prospect_id
           AND pe2.status IN ('active', 'waiting_partner')
       )
       LIMIT ${parseInt(maxThisTick)}
       FOR UPDATE`
    );

    if (candidates.length > 0) {
      // IMMEDIATELY mark as 'sending' so no other tick can pick this up
      // Status goes to 'sending', we'll set it back to 'active' after send completes
      await connection.execute(
        "UPDATE prospect_sequence_enrollment SET status = 'sending', paused_at = NOW() WHERE id = ?",
        [candidates[0].id]
      );
    }

    await connection.commit();
    enrollments = candidates;
  } catch (lockErr) {
    await connection.rollback();
    console.error(`[Scheduler] Lock error for ${agent.name}: ${lockErr.message}`);
  } finally {
    connection.release();
  }

  let sentCount = 0;

  for (const enrollment of enrollments) {
    // Email verification gate: skip invalid/disposable emails
    if (enrollment.email_status === 'invalid' || enrollment.email_status === 'disposable') {
      await pool.execute(
        "UPDATE prospect_sequence_enrollment SET status = 'cancelled' WHERE id = ?",
        [enrollment.id]
      );
      console.log(`[Scheduler] Skipping ${enrollment.email} - email_status: ${enrollment.email_status}`);
      continue;
    }

    // Pre-send verification (NeverBounce): verify any not-yet-verified address before
    // its FIRST send, across every enroll path. No-op if NEVERBOUNCE_API_KEY is unset
    // (verifyEmail returns 'skipped' -> allowed), so this is safe even before the key is added.
    if (enrollment.current_step === 1 && needsVerification(enrollment.email_status)) {
      try {
        const { verifyAndUpdate } = await import('./emailVerification.js');
        const safe = await verifyAndUpdate(enrollment.prospect_id);
        if (!safe) {
          console.log(`[Verify] ${enrollment.email} blocked pre-send (drip)`);
          continue; // verifyAndUpdate already cancelled the enrollment + excluded the address
        }
      } catch (e) { console.error(`[Verify] ${enrollment.email}:`, e.message); }
    }

    // REPLY-STOP: never drop a scripted follow-up into a thread someone has replied to.
    // The drip had no reply handling at all, so a partner or prospect reply got talked
    // over minutes later in the same thread (Jared's Aug-28 reply-alls: 15 threads, one
    // 8 minutes behind him). Pause and leave the thread to a human instead.
    if (enrollment.current_step > 1 && enrollment.conversation_id) {
      const agentMailbox = agent.smtp_user || agent.email;
      try {
        const inThread = await getInboxByConversation({
          email: agentMailbox,
          conversationId: enrollment.conversation_id,
        });
        const humanReplies = (inThread || []).filter(m => {
          const from = (m.from?.emailAddress?.address || '').toLowerCase();
          if (!from) return false;
          if (/mailer-daemon|postmaster|microsoftexchange|noreply|no-reply/i.test(from)) return false;
          return !from.endsWith('@1cloudnow.com'); // our own agents aren't a reply
        });
        if (humanReplies.length > 0) {
          const who = humanReplies[0].from.emailAddress.address;
          await pool.execute(
            "UPDATE prospect_sequence_enrollment SET status = 'paused', paused_at = NOW() WHERE id = ?",
            [enrollment.id]
          );
          console.log(`[ReplyStop] ${enrollment.email}: reply from ${who} on this thread - drip PAUSED at step ${enrollment.current_step}`);
          continue;
        }
      } catch (replyErr) {
        // Fail CLOSED. A missed check would resume talking over replies, which is the
        // exact failure this guards; skipping a tick only delays the send.
        console.error(`[ReplyStop] check failed for ${enrollment.email}: ${replyErr.message} - skipping this tick`);
        await pool.execute(
          "UPDATE prospect_sequence_enrollment SET status = 'active' WHERE id = ?",
          [enrollment.id]
        );
        continue;
      }
    }

    // Get the current step content
    const [steps] = await pool.execute(
      `SELECT * FROM sequence_steps
       WHERE sequence_id = ? AND step_number = ?`,
      [enrollment.sequence_id, enrollment.current_step]
    );

    if (steps.length === 0) {
      // Sequence completed — mark completed (was 'sending' from the lock)
      await pool.execute(
        `UPDATE prospect_sequence_enrollment SET status = 'completed', completed_at = NOW()
         WHERE id = ?`,
        [enrollment.id]
      );
      continue;
    }

    const step = steps[0];

    // PARTNER CC: if this step's copy states a partner is CC'd (cc_partner flag),
    // actually put that partner on the CC line. Mapping comes from partner_sequences
    // (drip agent -> partner_agent). Never claim a CC we don't make.
    let ccPartner = null;
    if (step.cc_partner) {
      const [partnerRows] = await pool.execute(
        `SELECT pa.email
           FROM partner_sequences ps
           JOIN agents pa ON pa.id = ps.partner_agent_id
          WHERE ps.agent_id = ?
          LIMIT 1`,
        [agent.id]
      );
      ccPartner = partnerRows[0]?.email || null;
      if (!ccPartner) {
        console.error(`[CC-GUARD] step ${step.id} is flagged cc_partner but no partner is mapped for agent ${agent.id} (${agent.name}). Email would falsely claim a CC.`);
      }
    }

    // A/B Testing: check if this step has an active test
    let abVariant = null;
    let useSubject = step.subject_line;
    let useBody = step.body_html || step.body_text;
    try {
      abVariant = await getABVariant(step.id);
      if (abVariant) {
        useSubject = abVariant.subject_line;
        useBody = abVariant.body_html;
      }
    } catch (abErr) {
      // Fall back to original step content
    }

    // Personalize content
    let subject = personalizeContent(useSubject, enrollment);
    let body = personalizeContent(useBody, enrollment);

    // AI Personalization: Step 1 opener, SIGNAL INTEL LEADS ONLY.
    // The opener exists to name the news trigger that made the lead worth contacting;
    // an Apollo-sourced lead has no trigger, so it gets the plain copy instead of a
    // generic AI line. Same detection the generator itself uses (columns, or the older
    // "SIGNAL INTEL" source-field format).
    let aiOpener = null;
    const hasSignalTrigger =
      !!(enrollment.signal_trigger_type && enrollment.signal_headline) ||
      /SIGNAL INTEL/i.test(enrollment.source || '');

    if (enrollment.current_step === 1 && hasSignalTrigger) {
      try {
        // Check for cached opener first
        const [cachedRows] = await pool.execute(
          'SELECT personalized_opener FROM prospects WHERE id = ?',
          [enrollment.prospect_id]
        );
        const cached = cachedRows[0]?.personalized_opener;

        if (cached) {
          aiOpener = cached;
        } else {
          aiOpener = await generatePersonalizedOpener({ prospect: enrollment, agent });
          // Cache on prospect for re-enrollments
          await pool.execute(
            'UPDATE prospects SET personalized_opener = ? WHERE id = ?',
            [aiOpener, enrollment.prospect_id]
          );
        }
      } catch (aiErr) {
        console.error(`[AI] Opener failed for ${enrollment.email}:`, aiErr.message);
        aiOpener = null;
      }
    }

    // Fill the tag, or drop its whole paragraph so non-signal leads don't ship a blank gap.
    body = aiOpener
      ? body.replace(/\{\{aiOpener\}\}/g, aiOpener)
      : body.replace(/<p>\s*\{\{aiOpener\}\}\s*<\/p>\s*/gi, '').replace(/\{\{aiOpener\}\}/g, '');

    try {
      // Random delay between emails: 45-120 seconds
      if (sentCount > 0) {
        const delaySec = Math.floor(Math.random() * 76) + 45;
        console.log(`[Scheduler] ${agent.name}: waiting ${delaySec}s before next send...`);
        await randomDelay(delaySec * 1000, delaySec * 1000);
      }

      const fromEmail = agent.smtp_user || agent.email;
      let sendResult;
      let threadedReply = false;

      // THREADING: Steps 2+ reply in the same thread as Step 1
      if (enrollment.current_step > 1 && enrollment.last_message_id) {
        try {
          await replyToMessage({ fromEmail, messageId: enrollment.last_message_id, html: body });
          threadedReply = true;

          // Log to sent_emails manually since we bypassed sendEmail()
          const [insertResult] = await pool.execute(
            `INSERT INTO sent_emails (prospect_id, agent_id, to_email, sequence_step_id, subject, body, sent_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW())`,
            [enrollment.prospect_id, agent.id, enrollment.email, step.id, subject, body]
          );
          sendResult = { sentEmailId: insertResult.insertId };

          console.log(`[Scheduler] ${agent.name} -> ${enrollment.email} (step ${enrollment.current_step}, THREADED reply)`);
        } catch (threadErr) {
          console.log(`[Scheduler] Thread reply failed for ${enrollment.email}: ${threadErr.message}, sending as new email`);
          // Fall through to normal send below
        }
      }

      // Step 1 or thread reply failed: send as new email
      if (!threadedReply) {
        sendResult = await sendEmail({
          agent,
          to: enrollment.email,
          cc: ccPartner,
          subject,
          html: body,
          text: step.body_text ? personalizeContent(step.body_text, enrollment) : undefined,
          prospectId: enrollment.prospect_id,
          stepId: step.id,
        });

        if (enrollment.current_step === 1) {
          console.log(`[Scheduler] ${agent.name} -> ${enrollment.email} (step 1, NEW thread${aiOpener ? ', AI opener' : ''}${abVariant ? `, variant ${abVariant.variant_label}` : ''})`);
        } else {
          console.log(`[Scheduler] ${agent.name} -> ${enrollment.email} (step ${enrollment.current_step}, standalone${abVariant ? `, variant ${abVariant.variant_label}` : ''})`);
        }
      }

      // CRITICAL: Advance step + release lock IMMEDIATELY after send success.
      console.log(`[ADVANCE-DEBUG] ${enrollment.email} enrollment=${enrollment.id} sendResult=${JSON.stringify(sendResult)} sentEmailId=${sendResult?.sentEmailId}`);
      if (sendResult?.sentEmailId) {
        const [advResult] = await pool.execute(
          "UPDATE prospect_sequence_enrollment SET current_step = current_step + 1, status = 'active', paused_at = NULL WHERE id = ?",
          [enrollment.id]
        );
        console.log(`[ADVANCE-DEBUG] ${enrollment.email} UPDATE result: affected=${advResult.affectedRows} changed=${advResult.changedRows}`);

        // VERIFY it actually changed
        const [verify] = await pool.execute('SELECT current_step, status FROM prospect_sequence_enrollment WHERE id = ?', [enrollment.id]);
        console.log(`[ADVANCE-DEBUG] ${enrollment.email} VERIFIED: step=${verify[0]?.current_step} status=${verify[0]?.status}`);

        sentCount++;
      } else {
        await pool.execute(
          "UPDATE prospect_sequence_enrollment SET status = 'active', paused_at = NULL WHERE id = ?",
          [enrollment.id]
        );
        console.error(`[ADVANCE-DEBUG] ${enrollment.email} NO sentEmailId - lock released without advance. sendResult was: ${JSON.stringify(sendResult)}`);
        continue;
      }

      // Post-processing wrapped in try/catch so any failure doesn't affect the advance
      try {
        // Store AI opener and A/B variant on the sent_email record
        if (sendResult?.sentEmailId) {
          const updates = [];
          const updateParams = [];
          if (aiOpener) { updates.push('ai_opener = ?'); updateParams.push(aiOpener); }
          if (abVariant) { updates.push('ab_variant_id = ?'); updateParams.push(abVariant.id); }
          if (updates.length > 0) {
            updateParams.push(sendResult.sentEmailId);
            await pool.execute(`UPDATE sent_emails SET ${updates.join(', ')} WHERE id = ?`, updateParams);
          }
          if (abVariant) {
            try { await recordVariantSend(abVariant.id); } catch (e) { /* non-fatal */ }
          }
        }

        // THREADING: After sending, grab the messageId from Graph for next step's reply
        await randomDelay(5000, 8000); // Wait 5-8s for Graph to index
        const lastSent = await getLastSentTo({ fromEmail, toEmail: enrollment.email });
        if (lastSent?.id) {
          await pool.execute(
            'UPDATE prospect_sequence_enrollment SET conversation_id = ?, last_message_id = ? WHERE id = ?',
            [lastSent.conversationId || null, lastSent.id, enrollment.id]
          );
        }
      } catch (postErr) {
        console.log(`[Scheduler] Post-send processing failed for ${enrollment.email}: ${postErr.message} (send already committed)`);
      }

      // Create LinkedIn tasks at step boundaries (after Steps 2 and 4)
      try {
        // current_step was already incremented so subtract 1 to get the step we just sent
        await createLinkedInTask(enrollment.prospect_id, agent.id, enrollment.current_step);
      } catch (e) { /* non-fatal */ }
    } catch (err) {
      console.error(`Send failed for ${enrollment.email}:`, err.message);
      // RELEASE THE LOCK even on failure so enrollment isn't stuck in 'sending'
      // DO NOT advance step — send did not succeed
      try {
        await pool.execute(
          "UPDATE prospect_sequence_enrollment SET status = 'active', paused_at = NULL WHERE id = ?",
          [enrollment.id]
        );
      } catch (unlockErr) {
        console.error(`CRITICAL: Could not unlock enrollment ${enrollment.id}: ${unlockErr.message}`);
      }
    }
  }

  } catch (outerErr) {
    console.error(`[Scheduler] Outer error for ${agent.name}: ${outerErr.message}`);
  } finally {
    // ALWAYS release the global scheduler lock for this agent
    try {
      await releaseSchedulerLock(lockConn, agent.id);
      lockConn.release();
    } catch (e) { /* non-fatal */ }
  }

  return typeof sentCount !== 'undefined' ? sentCount : 0;
}

function personalizeContent(content, prospect) {
  if (!content) return '';
  let result = content
    .replace(/\{\{firstName\}\}/g, prospect.first_name || '')
    .replace(/\{\{lastName\}\}/g, prospect.last_name || '')
    .replace(/\{\{company\}\}/g, prospect.company || '')
    .replace(/\{\{email\}\}/g, prospect.email || '');
  // Industry: prospects sourced outside Apollo can have it blank, which would leave
  // "the  industry" mid-sentence. Fall back to "your industry" so the copy still reads.
  const industry = (prospect.industry || '').trim();
  result = industry
    ? result.replace(/\{\{industry\}\}/g, industry)
    : result.replace(/the\s+\{\{industry\}\}\s+industry/gi, 'your industry');
  // SAFETY NET: strip ANY remaining unfilled merge tags so {{anything}} never appears in sent email
  result = result.replace(/\{\{[^}]+\}\}/g, '');
  return result;
}

// Main scheduler
export function startScheduler() {
  // Send queue processor — every 3 minutes (sends 1-3 emails per agent per tick)
  // With 30 daily limit and 9hr window (8am-5pm = 540min / 3min = 180 ticks)
  // That spreads 30 emails across 180 ticks = ~1 every 6 ticks = ~1 every 18 min per agent
  // Each agent is offset by a random delay so they don't all fire at the same second
  cron.schedule('*/3 * * * *', async () => {
    console.log(`[Scheduler] Drip tick fired at ${new Date().toISOString()}`);
    try {
      const [agents] = await pool.execute(
        "SELECT * FROM agents WHERE role = 'outbound' AND status = 'active'"
      );

      console.log(`[Scheduler] Active outbound agents: ${agents.map(a => a.name).join(', ') || 'NONE'}`);

      // Shuffle agent order each tick so they don't always send in the same sequence
      const shuffled = agents.sort(() => Math.random() - 0.5);

      for (let i = 0; i < shuffled.length; i++) {
        const agent = shuffled[i];
        // Stagger agents: each one waits at least 60s more than the previous + 0-30s jitter
        // so sends are never bunched together (e.g. agents fire at ~0s, ~75s, ~150s, ~225s)
        const offsetSec = (i * 60) + Math.floor(Math.random() * 31);
        await randomDelay(offsetSec * 1000, offsetSec * 1000);

        const sent = await processAgentQueue(agent);
        if (sent > 0) {
          console.log(`[Scheduler] ${agent.name}: sent ${sent} email(s) this tick`);
        } else {
          console.log(`[Scheduler] ${agent.name}: no send this tick (gap/limit/window)`);
        }
      }
    } catch (err) {
      console.error('[Scheduler] Error:', err.message);
    }
  });

  // Daniel (Operations Manager) works emails Jonathan forwards him — every 2 minutes.
  // Does nothing unless DANIEL_INBOX_ENABLED=true.
  cron.schedule('*/2 * * * *', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    try {
      const { checkDanielInbox } = await import('./daniel.js');
      const n = await checkDanielInbox();
      if (n > 0) console.log(`[Daniel] Worked ${n} email(s)`);
    } catch (err) {
      console.error('[Scheduler] Daniel inbox error:', err.message);
    }
  });

  // Daniel reads Jonathan's inbox (DANIEL_TRIAGE_MODE=watch or act) — every 3 minutes.
  cron.schedule('*/3 * * * *', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    if (!['watch', 'act'].includes(process.env.DANIEL_TRIAGE_MODE)) return;
    try {
      const { checkJonathanInbox } = await import('./danielTriage.js');
      await checkJonathanInbox();
    } catch (err) {
      console.error('[Scheduler] Daniel triage error:', err.message);
    }
  });

  // Daniel's daily Teams/Outlook sends (meeting prep, Tue-Fri reminder, alarms) are PAUSED
  // (Jonathan, 3 Nov 2026: Mondays only, until further notice).  DANIEL_DAILY_ENABLED=true turns them back on.
  const danielDailyOn = () => process.env.DANIEL_DAILY_ENABLED === 'true';

  // Daniel's meeting prep, 2 business days ahead (Central time, weekdays 7:30am).
  cron.schedule('30 7 * * 1-5', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    if (!danielDailyOn()) return;
    try {
      const { prepUpcomingMeetings } = await import('./danielMeetings.js');
      await prepUpcomingMeetings();
    } catch (err) {
      console.error('[Scheduler] Daniel meeting prep error:', err.message);
    }
  }, { timezone: 'America/Chicago' });

  // Daniel's weekly brief (Central time, Mondays 8:00am): the week ahead, last week, health, looking ahead.
  cron.schedule('0 8 * * 1', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    try {
      const { sendBrief } = await import('./danielBrief.js');
      await sendBrief();
    } catch (err) {
      console.error('[Scheduler] Daniel brief error:', err.message);
      try {   // never lose the reminders: fall back to the plain list
        const { sendDueList } = await import('./daniel.js');
        await sendDueList();
      } catch (e2) { console.error('[Scheduler] Daniel 8am list error:', e2.message); }
    }
  }, { timezone: 'America/Chicago' });

  // Tuesday to Friday 8:00am CT: a one-line Teams reminder, only when something is due (no AI, free).
  cron.schedule('0 8 * * 2-5', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    if (!danielDailyOn()) return;
    try {
      const { sendDailyReminders } = await import('./danielBrief.js');
      await sendDailyReminders();
    } catch (err) {
      console.error('[Scheduler] Daniel daily reminder error:', err.message);
    }
  }, { timezone: 'America/Chicago' });

  // Daniel's alarms: every 15 minutes, weekdays 7am-6pm CT (checks itself), each alarm at most every 6 hours.
  cron.schedule('*/15 * * * *', async () => {
    if (process.env.DANIEL_INBOX_ENABLED !== 'true') return;
    if (!danielDailyOn()) return;
    try {
      const { checkAndAlert } = await import('./danielHealth.js');
      await checkAndAlert();
    } catch (err) {
      console.error('[Scheduler] Daniel health error:', err.message);
    }
  });

  // Portal customers + Atomic Data: stop + Do Not Contact anyone from them; open deals are only listed.
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { runPortalHold } = await import('./portalHold.js');
      const r = await runPortalHold(pool);
      if (r.fresh) console.log(`[Portal hold] ${r.fresh} new (${r.mode})`);
    } catch (err) {
      console.error('[Scheduler] Portal hold error:', err.message);
    }
  });

  // IMAP poll — every 5 minutes
  cron.schedule('*/5 * * * *', async () => {
    try {
      const { checkNewEmails } = await import('./imap.js');
      const [agents] = await pool.execute(
        "SELECT * FROM agents WHERE status = 'active'"
      );

      for (const agent of agents) {
        const newEmails = await checkNewEmails(agent);
        if (newEmails.length > 0) {
          console.log(`[IMAP] ${agent.name}: ${newEmails.length} new emails`);
        }
      }
    } catch (err) {
      console.error('[Scheduler] IMAP error:', err.message);
    }
  });

  // Auto-pull check — every hour
  cron.schedule('0 * * * *', async () => {
    console.log('[Scheduler] Checking agent queues for auto-pull...');
    try {
      const [agents] = await pool.execute(
        "SELECT * FROM agents WHERE role = 'outbound' AND status = 'active'"
      );

      for (const agent of agents) {
        const [queueCount] = await pool.execute(
          `SELECT COUNT(*) as count FROM prospects
           WHERE assigned_agent_id = ? AND status = 'in_sequence'`,
          [agent.id]
        );

        if (queueCount[0].count < agent.queue_threshold) {
          console.log(`[AutoPull] ${agent.name} queue low (${queueCount[0].count}/${agent.queue_threshold})`);
        }
      }
    } catch (err) {
      console.error('[Scheduler] Auto-pull error:', err.message);
    }
  });

  // Bounce detection — every 15 minutes
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { checkBounces } = await import('./imap.js');
      const [agents] = await pool.execute(
        "SELECT * FROM agents WHERE status = 'active'"
      );

      for (const agent of agents) {
        const bounced = await checkBounces(agent);
        if (bounced.length > 0) {
          console.log(`[Bounce] ${agent.name}: ${bounced.length} bounce(s) detected`);
        }
      }
    } catch (err) {
      console.error('[Scheduler] Bounce check error:', err.message);
    }
  });

  // =====================================================
  // PARTNER CADENCE — RE-ENABLED for Ed + Lauren Signal Intel sends
  cron.schedule('* * * * *', async () => {
    try {
      await processPartnerCadences();
    } catch (err) {
      console.error('[PartnerCadence] Error:', err.message);
    }
  });
  //
  // Partner reply detection still runs (checks for Jared's replies)
  cron.schedule('*/5 * * * *', async () => {
    try {
      await checkPartnerReplies();
    } catch (err) {
      console.error('[PartnerCadence] Reply check error:', err.message);
    }
  });

  // Kayla step 4 (reply-all on Steven's step 3) — every minute, only while Jonathan has
  // released a run for today (engine_runs).  Moved off the laptop 5 Nov 2026.
  cron.schedule('* * * * *', async () => {
    try {
      await runKaylaStep4Tick();
    } catch (err) {
      console.error('[KaylaStep4] Tick error:', err.message);
    }
  });

  // Stall watchdog — every 5 minutes: emails Jonathan if released sends go quiet
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runEngineWatchdog();
    } catch (err) {
      console.error('[Watchdog] Error:', err.message);
    }
  });

  // Hot prospect alerts — every 30 minutes
  cron.schedule('*/30 * * * *', async () => {
    try {
      // Find prospects who opened 3+ times but haven't replied and are still in sequence
      const [hotProspects] = await pool.query(`
        SELECT se.prospect_id, p.first_name, p.last_name, p.company, se.agent_id,
               MAX(se.open_count) AS max_opens, a.name AS agent_name
        FROM sent_emails se
        JOIN prospects p ON p.id = se.prospect_id
        JOIN agents a ON a.id = se.agent_id
        WHERE se.open_count >= 3
          AND p.status = 'in_sequence'
          AND se.sent_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
          AND NOT EXISTS (SELECT 1 FROM received_emails re WHERE re.prospect_id = se.prospect_id)
        GROUP BY se.prospect_id
      `);

      for (const hp of hotProspects) {
        console.log(`[HotAlert] ${hp.agent_name}: ${hp.first_name} ${hp.last_name} (${hp.company}) opened ${hp.max_opens}x - no reply yet`);
      }
    } catch (err) {
      console.error('[Scheduler] Hot alert error:', err.message);
    }
  });

  // Intent scoring — every hour
  cron.schedule('0 * * * *', async () => {
    try {
      const updated = await recalculateAllScores();
      if (updated > 0) {
        console.log(`[Scoring] Recalculated intent scores for ${updated} prospects`);
      }
    } catch (err) {
      console.error('[Scheduler] Scoring error:', err.message);
    }
  });

  // Domain health check — daily at 7am CT (12pm UTC)
  cron.schedule('0 12 * * *', async () => {
    try {
      await checkDomainHealth('1cloudnow.com');
    } catch (err) {
      console.error('[Scheduler] Domain health error:', err.message);
    }
  });

  // Signal Intel — weekly scan + auto-stage, Monday 6am CT (11am UTC).
  // OFF unless SIGNAL_INTEL_WEEKLY=on.  The scan enriches leads through Apollo (1 credit
  // each, up to 60 a run) and Jonathan does not want the platform spending credits on
  // its own (2026-10-11).  The Scan button on the Signal Intel page still works.
  if (process.env.SIGNAL_INTEL_WEEKLY === 'on') cron.schedule('0 11 * * 1', async () => {
    try {
      const { runFullScan, autoStageQualifiedLeads } = await import('./signalIntel.js');
      console.log('[Scheduler] Weekly Signal Intel scan starting...');
      const scan = await runFullScan({ limit: 60 });
      console.log('[Scheduler] Signal Intel scan complete:', scan);

      const stage = await autoStageQualifiedLeads();
      console.log(`[Scheduler] Signal Intel staged ${stage.stagedCount} lead(s) as PAUSED, skipped ${stage.skippedCount}`);

      if (stage.stagedCount > 0) {
        const { sendMail } = await import('./graph.js');
        const lines = stage.staged
          .map(s => `- ${s.company} (score ${s.score}, ${s.vertical}) -> ${s.sequenceId === 1 ? 'Jared' : 'Ed'}`)
          .join('\n');
        await sendMail({
          fromEmail: 'mbarrett@1cloudnow.com',
          to: process.env.OWNER_ALERT_EMAIL || 'jonathan@1cloudcommunications.com',
          subject: `[Signal Intel] ${stage.stagedCount} new leads staged for review`,
          html: `<p>The weekly scan staged ${stage.stagedCount} lead(s) as PAUSED step-1.  Nothing sends until you release them.</p><pre>${lines}</pre>`,
        });
      }
    } catch (err) {
      console.error('[Scheduler] Weekly Signal Intel job failed:', err);
    }
  });

  console.log('[Scheduler] Started — drip(3m), IMAP(5m), bounce(15m), hotAlerts(30m), autoPull(1h), scoring(1h), domainHealth(daily), partnerReplyCheck(5m), signalIntel(weekly Mon: ' + (process.env.SIGNAL_INTEL_WEEKLY === 'on' ? 'ON' : 'OFF') + ')');
  console.log('[Scheduler] Partner cadence SENDING is MANUAL ONLY via /api/partner-cadence/send-next');
}

// =====================================================
// PARTNER REPLY DETECTION ONLY (no sending)
// Checks for Jared's reply-all on waiting_partner enrollments
// =====================================================

async function checkPartnerReplies() {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const todayIdx = ctDayIdx();
  if (todayIdx < 1 || todayIdx > 5) return; // Mon-Fri only

  if (!inPartnerWindow()) return; // 7:40am-4:55pm CT only

  const [enrollments] = await pool.query(
    `SELECT pe.*, p.email AS prospect_email, p.first_name, p.last_name,
            a.name AS agent_name, a.smtp_user AS agent_smtp_user, a.email AS agent_email,
            pa.name AS partner_name, pa.email AS partner_email
     FROM partner_enrollments pe
     JOIN prospects p ON p.id = pe.prospect_id
     JOIN agents a ON a.id = pe.agent_id
     JOIN agents pa ON pa.id = pe.partner_agent_id
     WHERE pe.status = 'waiting_partner' AND pe.current_step = 2
     AND pe.updated_at < DATE_SUB(NOW(), INTERVAL 4 HOUR)`
  );

  // Cache of recent partner messages per agent mailbox, for the broken-thread
  // fallback (e.g. Comcast rewrites the thread and the reply gets a NEW
  // conversationId — conversationId match alone misses those replies).
  const recentPartnerMsgs = new Map();

  for (const enrollment of enrollments) {
    try {
      const agentMailbox = enrollment.agent_smtp_user || enrollment.agent_email;
      let partnerMsg = null;

      if (enrollment.conversation_id) {
        const partnerReplies = await getInboxByConversation({
          email: agentMailbox,
          conversationId: enrollment.conversation_id,
          fromEmail: enrollment.partner_email,
        });
        if (partnerReplies && partnerReplies.length > 0) partnerMsg = partnerReplies[0];
      }

      // Fallback: match by partner sender + company name in a reply subject
      if (!partnerMsg && enrollment.company) {
        const cacheKey = `${agentMailbox}|${enrollment.partner_email}`;
        if (!recentPartnerMsgs.has(cacheKey)) {
          const { getRecentInboxFrom } = await import('./graph.js');
          recentPartnerMsgs.set(cacheKey, await getRecentInboxFrom({
            email: agentMailbox,
            fromEmail: enrollment.partner_email,
            sinceDays: 14,
          }));
        }
        const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const companyNorm = norm(enrollment.company);
        if (companyNorm) {
          partnerMsg = recentPartnerMsgs.get(cacheKey).find(m =>
            /^re:/i.test(m.subject || '') && norm(m.subject).includes(companyNorm)
          ) || null;
          if (partnerMsg) {
            console.log(`[PartnerCadence] Fallback subject match (broken thread) for ${enrollment.first_name} ${enrollment.last_name}: "${partnerMsg.subject}"`);
          }
        }
      }

      if (partnerMsg) {
        await pool.execute(
          `UPDATE partner_enrollments
           SET current_step = 3, status = 'active',
               partner_replied_at = ?, last_message_id = ?, updated_at = NOW()
           WHERE id = ?`,
          [new Date(partnerMsg.receivedDateTime), partnerMsg.id, enrollment.id]
        );
        console.log(`[PartnerCadence] Partner ${enrollment.partner_name} replied for ${enrollment.first_name} ${enrollment.last_name} - ready for Step 3`);
      }
    } catch (err) {
      console.error(`[PartnerCadence] Reply check error (enrollment ${enrollment.id}, ${enrollment.first_name} ${enrollment.last_name}): ${err.message}`);
    }
  }
}

// =====================================================
// PARTNER CADENCE SENDING (exported for manual API use ONLY)
// =====================================================

async function processPartnerCadences() {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const today = days[ctDayIdx()];
  const todayIdx = days.indexOf(today);
  if (todayIdx < 1 || todayIdx > 5) {
    return; // Mon-Fri only
  }

  if (!inPartnerWindow()) {
    return; // 8am-4:55pm CT only
  }

  // Per-agent pacing: at most 1 send per agent per tick (ticks run every minute),
  // and only when that agent's last email of ANY kind (drip or partner) is at
  // ~2 minutes old.  110s (not 120) so the tick 2 minutes after a send qualifies:
  // with 120 the send's own few seconds of latency pushed every gap to 3:00.
  // Jonathan set 2 min gaps on 2026-10-07 (was 3-5).  No pre-send sleep.
  const gapSec = 110;
  // Kayla Pierce (agent 9) only: 2 or 3 minute gaps, picked at random each tick, so her sends
  // spread across the day (Jonathan 2026-11-11; was 50s = 1-minute gaps since 2026-10-30).
  // 12 Nov 2026 only (late 8:36am start): flat 2 minutes so all 200 finish before 4:55pm CT.
  // Goes back to random 2/3 on its own from 13 Nov (date checked in Central time).
  // 13 Nov 2026 only (Jonathan, 2:36pm start, 200 new step 1s): flat 1-minute gaps (50s, ticks
  // run every minute) so the last of the 200 go out before 4:55pm.
  const kaylaCtDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  // 18 Nov 2026 only (Jonathan, 1:40pm restart after the bounce-alarm hold, "go shorter spaces"):
  // flat 1-minute gaps so ~175 step 1s go out before 4:55pm.  Back to random 2/3 on 19 Nov.
  const KAYLA_GAP_SEC = kaylaCtDate === '2026-11-12' ? 110
    : (kaylaCtDate === '2026-11-13' || kaylaCtDate === '2026-11-18') ? 50
    // 2 Dec 2026 only (Jonathan "smaller gaps between sends"): resend started 1pm, flat 1-minute
    // gaps so 160 finish ~3:45pm.
    : kaylaCtDate === '2026-12-02' ? 50
    // 1 Dec 2026 only: flat 2-minute gaps so ~173 sends from 10:45am finish before 4:55pm.
    : kaylaCtDate === '2026-12-01' ? 110
    // 29 Dec 2026 only: flat 2-minute gaps so 120 from a noon start finish before 4:55pm.
    : kaylaCtDate === '2026-12-29' ? 110
    : (Math.random() < 0.5 ? 110 : 170);

  // "Today" in Central time, measured on the DB clock.  The Railway MySQL clock runs
  // ~5h ahead, so DATE(sent_at) = CURDATE() rolled the day over at ~2pm CT.  Counting
  // back the real minutes since CT midnight from the DB's NOW() is offset-proof.
  const ctNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const minsSinceCtMidnight = ctNow.getHours() * 60 + ctNow.getMinutes();
  // Step 1 limits live in kaylaStep4.js (step1DailyLimit) so the stall watchdog uses the same numbers.
  const KAYLA_STEP1_DAILY = step1DailyLimit(9, kaylaCtDate);
  const KAYLA_CAP_TODAY = kaylaCtDate === '2026-12-01' ? 250 : KAYLA_DAILY_CAP;
  const MEGAN_STEP1_DAILY = step1DailyLimit(2, kaylaCtDate);
  const DAILY_CAP = PARTNER_DAILY_CAP; // caps live in kaylaStep4.js so the watchdog uses the same numbers

  // A cross-agent "minimum gap since the last send from ANYONE" guard used to
  // live here. Removed 2026-09-03: it made Lauren wait on Megan's pace even
  // though they're different mailboxes with no shared rate limit -- Ed's queue
  // was starving behind Jared's for no real reason. Per-item 15-75s jitter in
  // the send loop, the per-prospect same-day dedup, and the per-agent 100/day
  // cap already cover what this was protecting against.

  // GLOBAL LOCK: prevent concurrent execution if multiple server instances are running
  const lockConn = await pool.getConnection();
  const [lockRows] = await lockConn.query(`SELECT GET_LOCK('partner_cadences', 0) AS got_lock`);
  if (lockRows[0].got_lock !== 1) {
    lockConn.release();
    console.log('[PartnerCadence] Another instance already running - skipping tick');
    return;
  }

  try {
  // Up to 3 per AGENT per tick (was: 3 total across ALL agents combined, before
  // that 1 total -- both inherited from the drip scheduler's single-mailbox
  // pacing and never rethought for partner cadence, where different agents are
  // different mailboxes with no shared rate limit). A global limit meant
  // whichever agent had the oldest partner reply -- Jared's, ordered ahead of
  // Ed's Sep-1 replies -- filled every slot every tick and Ed's queue never
  // got picked up at all. Observed live 2026-09-03: Jared-only sends for 50+
  // minutes straight while 92 due Ed follow-ups sat untouched. Partitioning by
  // agent_id gives each agent their own top-3, so agents run in parallel
  // instead of competing for one shared queue.
  //
  // Now 1 send per agent per tick, and it is the first DUE row, not the top row.
  // 2026-10-19: keeping only agent_rn <= 1 meant one not-yet-due thread (Megan's
  // seq 5 step 4, 15 business days) blocked 54 due law/accounting step 4s.  SQL
  // drops follow-ups that can't be due yet (business days <= calendar days, one
  // day of slack for clock skew, so delay 999 holds never come back); the exact
  // holiday-aware check is pickFirstDuePerAgent in partnerCadenceDue.js.
  const [candidates] = await pool.query(
    `SELECT * FROM (
       SELECT pe.*, p.email AS prospect_email, p.first_name, p.last_name, p.company,
              p.industry, p.city, p.state, p.title AS prospect_title,
              p.signal_trigger_type, p.signal_headline, p.intent_score, p.email_status,
              p.personalized_opener AS stored_opener,
              a.name AS agent_name, a.smtp_user AS agent_smtp_user, a.email AS agent_email,
              a.persona_voice AS agent_persona,
              pa.name AS partner_name, pa.email AS partner_email,
              ps.name AS sequence_name,
              pss_cur.step_type AS cur_step_type, pss_cur.delay_days AS cur_delay_days,
              ROW_NUMBER() OVER (
                PARTITION BY pe.agent_id
                ORDER BY pe.partner_replied_at ASC, pe.current_step DESC, pe.enrolled_at ASC
              ) AS agent_rn
     FROM partner_enrollments pe
     JOIN prospects p ON p.id = pe.prospect_id
     JOIN agents a ON a.id = pe.agent_id
     JOIN agents pa ON pa.id = pe.partner_agent_id
     JOIN partner_sequences ps ON ps.id = pe.sequence_id
     -- Only pick enrollments at a SENDABLE step. partner_reply (step 2) just waits
     -- for the partner and is handled by checkPartnerReplies; including it here let
     -- step-2 enrollments starve step-1 sends every tick (LIMIT 1).
     JOIN partner_sequence_steps pss_cur ON pss_cur.sequence_id = pe.sequence_id
                                        AND pss_cur.step_number = pe.current_step
                                        AND pss_cur.step_type IN ('agent_send_cc', 'agent_followup')
     WHERE pe.status IN ('active', 'waiting_partner')
     AND ps.status = 'active'
     -- Follow-ups can't be due before delay_days calendar days have passed
     AND (pss_cur.step_type <> 'agent_followup'
          OR DATEDIFF(NOW(), pe.partner_replied_at) + 1 >= pss_cur.delay_days)
     -- Hard per-agent daily ceiling: no agent sends more than DAILY_CAP emails/day,
     -- counting drip AND partner-cadence together (both write to sent_emails).
     -- Drip already self-limits via agents.daily_send_limit (40-46), but partner
     -- cadence had no ceiling at all -- an agent's combined total could run
     -- unbounded. This is a hard safety cap, not the per-channel target.
     AND (SELECT COUNT(*) FROM sent_emails se_cap
          WHERE se_cap.agent_id = pe.agent_id
            AND se_cap.sent_at >= NOW() - INTERVAL ${minsSinceCtMidnight} MINUTE) < IF(pe.agent_id = 9, ${KAYLA_CAP_TODAY}, IF(pe.agent_id = 2, ${MEGAN_DAILY_CAP}, ${DAILY_CAP}))
     -- Dead-status backstop: inbox actions set prospects.status but historically
     -- only cancelled the DRIP enrollment; never send partner steps to dead leads
     AND p.status NOT IN ('disqualified', 'unsubscribed', 'bounced', 'booked', 'handed_off', 'won', 'engaged')
     -- Per-agent gap: sent_at is written with NOW(), so compare on the DB clock
     AND NOT EXISTS (
       SELECT 1 FROM sent_emails se_gap
       WHERE se_gap.agent_id = pe.agent_id
         AND se_gap.sent_at > NOW() - INTERVAL IF(pe.agent_id = 9, ${KAYLA_GAP_SEC}, ${gapSec}) SECOND
     )
     AND NOT EXISTS (
       SELECT 1 FROM sent_emails se
       WHERE se.prospect_id = pe.prospect_id
         AND se.agent_id = pe.agent_id
         AND se.sent_at >= NOW() - INTERVAL ${minsSinceCtMidnight} MINUTE
     )
     AND NOT (pss_cur.step_type = 'agent_followup' AND pe.partner_replied_at IS NULL)
     -- New step 1s: Megan (2) and Kayla (9) each send 400 a week = 80 per workday, the rest of
     -- their day is follow-ups (Jonathan 18 Nov 2026).  Step 1 subjects all start 'Introduction'.
     -- Starts 19 Nov (18 Nov ran ~190 for Kayla on purpose).
     AND NOT (pss_cur.step_type = 'agent_send_cc' AND pe.agent_id IN (2, 9)
              AND ${kaylaCtDate >= '2026-11-19' ? 1 : 0} = 1
              AND (SELECT COUNT(*) FROM sent_emails s1
                   WHERE s1.agent_id = pe.agent_id AND s1.subject LIKE 'Introduction%'
                     AND s1.sent_at >= NOW() - INTERVAL ${minsSinceCtMidnight} MINUTE) >= IF(pe.agent_id = 9, ${KAYLA_STEP1_DAILY}, IF(pe.agent_id = 2, ${MEGAN_STEP1_DAILY}, ${STEP1_DAILY})))
     ) ranked
     WHERE agent_rn <= 200
     ORDER BY partner_replied_at ASC, current_step DESC, enrolled_at ASC, agent_rn ASC`
  );
  const enrollments = pickFirstDuePerAgent(candidates);

  for (const enrollment of enrollments) {
    try {
      // Get the current step
      const [steps] = await pool.execute(
        'SELECT * FROM partner_sequence_steps WHERE sequence_id = ? AND step_number = ?',
        [enrollment.sequence_id, enrollment.current_step]
      );

      if (steps.length === 0) {
        // Sequence completed
        await pool.execute(
          `UPDATE partner_enrollments SET status = 'completed', completed_at = NOW() WHERE id = ?`,
          [enrollment.id]
        );
        console.log(`[PartnerCadence] ${enrollment.first_name} ${enrollment.last_name} - sequence completed`);
        continue;
      }

      const step = steps[0];

      // Determine if this step is due
      let isDue = false;

      if (step.step_type === 'agent_send_cc') {
        // Step 1: check days since enrollment
        const [timeCheck] = await pool.execute(
          `SELECT DATE_ADD(pe.enrolled_at, INTERVAL ? DAY) AS due_at
           FROM partner_enrollments pe WHERE pe.id = ?`,
          [step.delay_days, enrollment.id]
        );
        isDue = new Date(timeCheck[0].due_at) <= new Date();

      } else if (step.step_type === 'partner_reply') {
        // Step 2: always check on every tick while waiting
        isDue = true;

      } else if (step.step_type === 'agent_followup') {
        // Steps 3-6: count business days since partner replied (excludes weekends + holidays)
        if (!enrollment.partner_replied_at) continue;
        const bizDaysSinceReply = countBusinessDays(new Date(enrollment.partner_replied_at), new Date());
        isDue = bizDaysSinceReply >= step.delay_days;
      }

      if (!isDue) continue;

      // ---- STEP TYPE: agent_send_cc (Step 1) ----
      if (step.step_type === 'agent_send_cc') {
        // DUAL-TRACK GUARD: entering the partner cadence takes the prospect off the
        // drip. A live drip alongside a partner thread produced duplicate intros
        // (May-8 drip cohort re-introduced by the 7/8 partner release).
        try {
          const [dripCancel] = await pool.execute(
            `UPDATE prospect_sequence_enrollment SET status = 'cancelled', completed_at = NOW()
             WHERE prospect_id = ? AND status IN ('active', 'paused')`,
            [enrollment.prospect_id]
          );
          if (dripCancel.affectedRows > 0) {
            console.log(`[PartnerCadence] Cancelled ${dripCancel.affectedRows} drip enrollment(s) for ${enrollment.prospect_email} (now on partner track)`);
          }
        } catch (e) { console.error(`[PartnerCadence] drip-cancel guard: ${e.message}`); }

        // Pre-send verification (NeverBounce) before the partner intro goes out CC'ing the partner.
        // No-op if NEVERBOUNCE_API_KEY is unset. Blocks invalid/disposable and cancels the enrollment.
        if (needsVerification(enrollment.email_status)) {
          try {
            const { verifyAndUpdate } = await import('./emailVerification.js');
            const safe = await verifyAndUpdate(enrollment.prospect_id);
            if (!safe) {
              console.log(`[Verify] ${enrollment.prospect_email} blocked pre-send (partner)`);
              continue; // verifyAndUpdate cancelled drip + partner enrollments + excluded
            }
          } catch (e) { console.error(`[Verify] partner ${enrollment.prospect_email}:`, e.message); }
        }

        const fromEmail = enrollment.agent_smtp_user || enrollment.agent_email;

        // Generate AI opener for Step 1 (fall back to pre-stored opener if live gen fails)
        let aiOpener = '';
        try {
          aiOpener = await generatePersonalizedOpener({
            prospect: enrollment,
            agent: { name: enrollment.agent_name, title: '', persona_voice: enrollment.agent_persona || '' },
          });
          if (aiOpener) await pool.execute('UPDATE prospects SET personalized_opener = ? WHERE id = ?', [aiOpener, enrollment.prospect_id]);
        } catch (aiErr) {
          console.log(`[PartnerCadence] AI opener failed for ${enrollment.prospect_email}: ${aiErr.message}`);
        }
        // Fallback: use the pre-generated stored opener (prospects.personalized_opener) if live gen produced nothing
        if (!aiOpener) aiOpener = enrollment.stored_opener || '';

        // Personalize content - aiOpener tag gets replaced, safety net strips any remaining tags
        let body = step.body_html || '';
        body = body.replace(/\{\{aiOpener\}\}/g, aiOpener);
        body = personalizeContent(body, enrollment);
        // A/B test on the intro copy, if one is running (cadenceAb.js, 19 Nov 2026).
        const { applyAb, recordAbSend } = await import('./cadenceAb.js');
        const abRes = await applyAb({ stepKey: 'step1', agentId: enrollment.agent_id, prospectId: enrollment.prospect_id,
          html: body, partnerName: String(enrollment.partner_name || '').split(' ')[0] });
        body = abRes.html;
        body = withOptOut(body, enrollment.prospect_id, enrollment.prospect_email); // "Not a fit? Unsubscribe here" (17 Nov 2026)
        const subject = personalizeContent(step.subject_line, enrollment);


        // BCC Jonathan ONLY on the Baird Medical step-1 TEST send (enrollment 1032).
        // Scoped to the test so the rest of the Ed batch is NOT BCC'd. Remove after test confirmed.
        const bccJonathan = (enrollment.id === 1032)
          ? 'jonathan@1cloudcommunications.com' : undefined;

        await sendMail({
          fromEmail,
          to: enrollment.prospect_email,
          cc: enrollment.partner_email,
          bcc: bccJonathan,
          subject,
          html: body,
        });

        // Log to sent_emails
        const [s1Logged] = await pool.execute(
          `INSERT INTO sent_emails (prospect_id, agent_id, subject, body, sent_at)
           VALUES (?, ?, ?, ?, NOW())`,
          [enrollment.prospect_id, enrollment.agent_id, subject, body]
        );
        await recordAbSend({ ab: abRes.ab, prospectId: enrollment.prospect_id, agentId: enrollment.agent_id, sentEmailId: s1Logged.insertId });

        // Wait for Graph to index the message, then grab conversationId + messageId
        let conversationId = null;
        let messageId = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await randomDelay(5000, 8000);
            const lastSent = await getLastSentTo({ fromEmail, toEmail: enrollment.prospect_email });
            if (lastSent?.conversationId) {
              conversationId = lastSent.conversationId;
              messageId = lastSent.id;
              break;
            }
          } catch (e) {
            console.log(`[PartnerCadence] getLastSentTo failed (attempt ${attempt + 1}/3): ${e.message}`);
          }
          console.log(`[PartnerCadence] Waiting for Graph to index sent message (attempt ${attempt + 1}/3)...`);
        }

        // Update enrollment: advance to step 2, set waiting_partner
        await pool.execute(
          `UPDATE partner_enrollments
           SET current_step = 2, status = 'waiting_partner',
               conversation_id = ?, last_message_id = ?, updated_at = NOW()
           WHERE id = ?`,
          [conversationId, messageId, enrollment.id]
        );

        if (!conversationId) {
          console.log(`[PartnerCadence] WARNING: Could not get conversationId for ${enrollment.prospect_email} - will retry on next tick`);
        } else {
          console.log(`[PartnerCadence] ${enrollment.agent_name} -> ${enrollment.prospect_email} (Step 1, CC: ${enrollment.partner_name})`);
        }
      }

      // ---- STEP TYPE: partner_reply (Step 2) ----
      else if (step.step_type === 'partner_reply' && enrollment.status === 'waiting_partner') {
        // If we still don't have a conversationId, try to get it
        if (!enrollment.conversation_id) {
          const fromEmail = enrollment.agent_smtp_user || enrollment.agent_email;
          const lastSent = await getLastSentTo({ fromEmail, toEmail: enrollment.prospect_email });
          if (lastSent?.conversationId) {
            await pool.execute(
              `UPDATE partner_enrollments SET conversation_id = ?, last_message_id = ? WHERE id = ?`,
              [lastSent.conversationId, lastSent.id, enrollment.id]
            );
            enrollment.conversation_id = lastSent.conversationId;
            enrollment.last_message_id = lastSent.id;
            console.log(`[PartnerCadence] Recovered conversationId for ${enrollment.prospect_email}`);
          } else {
            continue; // Still no conversationId, try again next tick
          }
        }

        // Check the AGENT's inbox for a reply from the partner on this thread
        // (Partner is external, so we can't read their mailbox - but when they
        //  reply-all, the agent gets a copy in their inbox)
        try {
          const agentMailbox = enrollment.agent_smtp_user || enrollment.agent_email;
          const partnerReplies = await getInboxByConversation({
            email: agentMailbox,
            conversationId: enrollment.conversation_id,
            fromEmail: enrollment.partner_email,
          });

          if (partnerReplies && partnerReplies.length > 0) {
            // Partner has replied! Advance to step 3
            const partnerMsg = partnerReplies[0];

            await pool.execute(
              `UPDATE partner_enrollments
               SET current_step = 3, status = 'active',
                   partner_replied_at = ?, last_message_id = ?, updated_at = NOW()
               WHERE id = ?`,
              [new Date(partnerMsg.receivedDateTime), partnerMsg.id, enrollment.id]
            );

            console.log(`[PartnerCadence] Partner ${enrollment.partner_name} replied for ${enrollment.first_name} ${enrollment.last_name} - advancing to Step 3`);
          }
        } catch (err) {
          console.error(`[PartnerCadence] Error checking for partner reply: ${err.message}`);
        }
      }

      // ---- STEP TYPE: agent_followup (Steps 3-6) ----
      else if (step.step_type === 'agent_followup' && enrollment.status === 'active') {
        const body = withOptOut(personalizeContent(step.body_html, enrollment), enrollment.prospect_id, enrollment.prospect_email);
        const fromEmail = enrollment.agent_smtp_user || enrollment.agent_email;

        // REPLY-STOP (partner): once the prospect side answers, a scripted follow-up must
        // not go out on top of it.  2026-10-08: Barry at McDonald Wholesale booked a
        // meeting and two prospects replied "no thanks", and all three were still due a
        // step-3 follow-up.  Our agents, the partner, bounces and out-of-office replies
        // don't count.  Pause (not cancel) so a human decides what happens next.
        if (enrollment.conversation_id) {
          try {
            const inThread = await getInboxByConversation({
              email: fromEmail,
              conversationId: enrollment.conversation_id,
            });
            const partnerEmail = (enrollment.partner_email || '').toLowerCase();
            const prospectSide = (inThread || []).filter(m => {
              const from = (m.from?.emailAddress?.address || '').toLowerCase();
              if (!from) return false;
              if (/mailer-daemon|postmaster|microsoftexchange|noreply|no-reply/i.test(from)) return false;
              if (from.endsWith('@1cloudnow.com') || from === partnerEmail) return false;
              if (/^(automatic reply|auto[- ]?reply|out of (the )?office)/i.test(m.subject || '')) return false;
              return true;
            });
            if (prospectSide.length > 0) {
              await pool.execute(
                "UPDATE partner_enrollments SET status = 'paused' WHERE id = ?",
                [enrollment.id]
              );
              console.log(`[ReplyStop] ${enrollment.prospect_email}: reply from ${prospectSide[0].from.emailAddress.address} on this thread - partner cadence PAUSED at step ${enrollment.current_step}`);
              continue;
            }
          } catch (replyErr) {
            // Fail closed: skipping a tick only delays the follow-up.
            console.error(`[ReplyStop] partner check failed for ${enrollment.prospect_email}: ${replyErr.message} - skipping this tick`);
            continue;
          }
        }

        // Try to reply in the same thread using the last message ID
        if (enrollment.last_message_id) {
          try {
            await replyToMessage({
              fromEmail,
              messageId: enrollment.last_message_id,
              html: body,
            });
            console.log(`[PartnerCadence] ${enrollment.agent_name} -> ${enrollment.prospect_email} (Step ${enrollment.current_step} in-thread reply)`);
          } catch (replyErr) {
            // If reply-to-thread fails, send standalone CC'ing partner so they stay in the loop
            console.log(`[PartnerCadence] Thread reply failed (${replyErr.message}), sending standalone CC partner`);
            const subject = `Re: ${personalizeContent(enrollment.sequence_name, enrollment)}`;
            await sendMail({ fromEmail, to: enrollment.prospect_email, cc: enrollment.partner_email, subject, html: body });
          }
        } else {
          // No thread to reply to - send standalone CC'ing partner
          const subject = `Re: ${personalizeContent(enrollment.sequence_name, enrollment)}`;
          await sendMail({ fromEmail, to: enrollment.prospect_email, cc: enrollment.partner_email, subject, html: body });
        }

        // Log to sent_emails
        await pool.execute(
          `INSERT INTO sent_emails (prospect_id, agent_id, subject, body, sent_at)
           VALUES (?, ?, ?, ?, NOW())`,
          [enrollment.prospect_id, enrollment.agent_id, `Partner cadence Step ${enrollment.current_step}`, body]
        );

        // Capture new message ID for thread continuity — non-fatal if Graph rejects filter
        await randomDelay(5000, 8000);
        let updatedMessageId = enrollment.last_message_id;
        try {
          const lastSent = await getLastSentTo({ fromEmail, toEmail: enrollment.prospect_email });
          if (lastSent?.id) updatedMessageId = lastSent.id;
        } catch (graphErr) {
          console.log(`[PartnerCadence] getLastSentTo failed (${graphErr.message}) - keeping existing message ID`);
        }

        // Advance to next step
        const nextStep = enrollment.current_step + 1;
        await pool.execute(
          `UPDATE partner_enrollments
           SET current_step = ?, last_message_id = ?, updated_at = NOW()
           WHERE id = ?`,
          [nextStep, updatedMessageId, enrollment.id]
        );
      }
    } catch (err) {
      console.error(`[PartnerCadence] Error processing ${enrollment.first_name} ${enrollment.last_name}: ${err.message}`);
    }
  }
  } finally {
    try {
      await lockConn.query(`SELECT RELEASE_LOCK('partner_cadences')`);
      lockConn.release();
    } catch (e) { /* non-fatal */ }
  }
}
