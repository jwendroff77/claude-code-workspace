import { ClientSecretCredential } from '@azure/identity';
import { Client } from '@microsoft/microsoft-graph-client';
import { TokenCredentialAuthenticationProvider } from '@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials/index.js';
import pool from '../db/connection.js';
import { classifyReply, generateReplyDraft } from './ai.js';
import { sendMail } from './graph.js';

const OWNER_ALERT_EMAIL = 'jonathan@1cloudcommunications.com';

let graphClient = null;

function getClient() {
  if (graphClient) return graphClient;

  const credential = new ClientSecretCredential(
    process.env.MS_TENANT_ID,
    process.env.MS_CLIENT_ID,
    process.env.MS_CLIENT_SECRET
  );

  const authProvider = new TokenCredentialAuthenticationProvider(credential, {
    scopes: ['https://graph.microsoft.com/.default'],
  });

  graphClient = Client.initWithMiddleware({ authProvider });
  return graphClient;
}

// Check for new emails via Microsoft Graph API (replaces IMAP)
export async function checkNewEmails(agent) {
  // Need the M365 login email (smtp_user) to read their mailbox
  const mailbox = agent.smtp_user || agent.email;
  if (!mailbox || agent.role === 'manual') return [];

  const client = getClient();
  const newEmails = [];

  try {
    // Scan all messages received in the last 2 hours (regardless of read status).
    // Relying on DB dedup instead of isRead prevents missed replies when a human
    // opens the email in Outlook before our poll runs.
    const since = new Date();
    since.setHours(since.getHours() - 2);
    const sinceStr = since.toISOString();

    const messages = await client
      .api(`/users/${mailbox}/mailFolders/Inbox/messages`)
      .filter(`receivedDateTime ge ${sinceStr}`)
      .select('id,subject,from,ccRecipients,toRecipients,bodyPreview,body,receivedDateTime,conversationId')
      .top(50)
      .orderby('receivedDateTime desc')
      .get();

    for (const msg of messages.value) {
      const fromEmail = msg.from?.emailAddress?.address;
      if (!fromEmail) continue;

      // Skip system/noreply emails
      if (fromEmail.includes('noreply') || fromEmail.includes('mailer-daemon') || fromEmail.includes('postmaster')) {
        continue;
      }

      // Check if we already logged this email (by subject + from + approximate time)
      const [existing] = await pool.execute(
        `SELECT id FROM received_emails
         WHERE agent_id = ? AND from_email = ? AND subject = ?
         AND received_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        [agent.id, fromEmail, msg.subject || '(no subject)']
      );

      if (existing.length > 0) continue; // Already processed

      // Check if this is from a known prospect
      const [prospects] = await pool.execute(
        'SELECT id, assigned_agent_id FROM prospects WHERE email = ?',
        [fromEmail]
      );

      let prospectId = prospects.length > 0 ? prospects[0].id : null;

      // Replies often come from a different address than the one we emailed
      // (Jack@TheFair.com vs jackm@thefair.com asked to unsubscribe on 7 Oct and was
      // never seen).  Fall back to the thread: whoever answers in a prospect's
      // conversation is that prospect's side, unless it's one of our agents or a partner.
      if (!prospectId && msg.conversationId) {
        const [ours] = await pool.execute(
          'SELECT id FROM agents WHERE LOWER(email) = ? OR LOWER(smtp_user) = ?',
          [fromEmail.toLowerCase(), fromEmail.toLowerCase()]
        );
        if (ours.length === 0 && !/@1cloud(now|communications)\.com$/i.test(fromEmail)) {
          const [byThread] = await pool.execute(
            `SELECT prospect_id FROM partner_enrollments WHERE conversation_id = ? AND agent_id = ?
             UNION SELECT prospect_id FROM prospect_sequence_enrollment WHERE conversation_id = ?
             LIMIT 1`,
            [msg.conversationId, agent.id, msg.conversationId]
          );
          if (byThread.length > 0) {
            prospectId = byThread[0].prospect_id;
            console.log(`[Inbox] ${agent.name}: ${fromEmail} matched to prospect #${prospectId} by thread`);
          }
        }
      }

      // Extract plain text from body
      const bodyText = msg.bodyPreview || '';

      // Extract CC recipients
      const ccEmails = (msg.ccRecipients || [])
        .map(r => r.emailAddress?.address)
        .filter(Boolean)
        .join(', ') || null;

      // Store in received_emails
      const [result] = await pool.execute(
        `INSERT INTO received_emails (prospect_id, agent_id, from_email, cc_emails, subject, body, body_text, received_at, sentiment)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'neutral')`,
        [
          prospectId,
          agent.id,
          fromEmail,
          ccEmails,
          msg.subject || '(no subject)',
          msg.body?.content || bodyText,
          bodyText,
          new Date(msg.receivedDateTime),
        ]
      );

      // If from a known prospect, forward to owner and run AI classification
      if (prospectId) {
        console.log(`[Inbox] ${agent.name}: Reply from ${fromEmail} (prospect #${prospectId})`);

        // Forward reply notification to owner (non-blocking)
        (async () => {
          try {
            const agentMailbox = agent.smtp_user || agent.email;
            const fwdSubject = `[Reply] ${msg.subject || '(no subject)'} — from ${fromEmail}`;
            const fwdHtml = `
              <p><strong>Prospect reply received</strong></p>
              <p><strong>From:</strong> ${fromEmail}<br>
              <strong>Agent:</strong> ${agent.name} (${agentMailbox})<br>
              <strong>Subject:</strong> ${msg.subject || '(no subject)'}</p>
              <hr>
              <div>${msg.body?.content || bodyText}</div>
            `;
            await sendMail({
              fromEmail: agentMailbox,
              to: OWNER_ALERT_EMAIL,
              subject: fwdSubject,
              html: fwdHtml,
            });
            console.log(`[Inbox] Forwarded reply from ${fromEmail} to ${OWNER_ALERT_EMAIL}`);
          } catch (fwdErr) {
            console.error(`[Inbox] Failed to forward reply to owner:`, fwdErr.message);
          }
        })();

        // AI: Analyze sentiment and generate draft reply (async, non-blocking)
        (async () => {
          try {
            const replyText = bodyText || msg.body?.content || '';
            const classResult = await classifyReply(replyText);
            const sentiment = classResult.classification;

            // Update sentiment and classification details on the received email
            await pool.execute(
              'UPDATE received_emails SET sentiment = ?, classification_details = ? WHERE id = ?',
              [sentiment, JSON.stringify(classResult), result.insertId]
            );

            // Retired / no longer in role + named a successor: stage them for Jonathan's
            // one-click approval (never sends on its own).  Uses the full body, not the
            // 255-char preview, because the successor's email is often further down.
            if (sentiment !== 'ooo') {
              try {
                const { handlePossibleReplacement } = await import('./replacement.js');
                const fullText = (msg.body?.content || bodyText || '')
                  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                  .replace(/<[^>]*>/g, ' ')
                  .replace(/&nbsp;/g, ' ')
                  .replace(/\s+/g, ' ')
                  .slice(0, 6000);
                const { replyOnly } = await import('./replyAutoStop.js');
                await handlePossibleReplacement({ agent, prospectId, subject: msg.subject || '', text: fullText, senderEmail: fromEmail,
                  ccEmails, ownText: replyOnly(msg.body?.content || bodyText || ''), sentiment });
              } catch (e) {
                console.error(`[Replacement] check failed for ${fromEmail}: ${e.message}`);
              }
            }

            // Said no / not now / wants a meeting: stop the cadence now, not at the next
            // funnel review (Jonathan 5 Nov 2026).
            try {
              const { autoStopOnReply, replyOnly } = await import('./replyAutoStop.js');
              const text = replyOnly(msg.body?.content || bodyText || '');
              const done = await autoStopOnReply(pool, { prospectId, agentId: agent.id, receivedEmailId: result.insertId, sentiment, text, senderEmail: fromEmail });
              if (done) console.log(`[AutoStop] ${agent.name}: ${fromEmail} (${sentiment}) - ${done}`);
            } catch (e) {
              console.error(`[AutoStop] failed for ${fromEmail}: ${e.message}`);
            }

            // Interested / question / not now: file it in the portal's Accounts > Prospects (28 Nov 2026).
            // Runs after the auto-stop so a "no" is already Unsubscribed and is not sent.  Off until PORTAL_PUSH_* are set.
            try {
              const { pushReplyToPortal } = await import('./portalPush.js');
              const r = await pushReplyToPortal(pool, result.insertId);
              if (r !== 'off' && r !== 'skipped') console.log(`[Portal] ${agent.name}: ${fromEmail} (${sentiment}) - ${r}`);
            } catch (e) {
              console.error(`[Portal] send failed for ${fromEmail}: ${e.message}`);
            }

            // Update A/B variant reply stats
            try {
              const { recordVariantReply } = await import('../routes/ab.js');
              await recordVariantReply(prospectId, sentiment);
            } catch (e) { /* non-fatal */ }

            // Generate draft reply for actionable replies
            const skipDraft = ['negative', 'ooo'].includes(sentiment);
            if (!skipDraft) {
              // Get prospect details
              const [prospectRows] = await pool.execute(
                'SELECT * FROM prospects WHERE id = ?',
                [prospectId]
              );
              if (prospectRows.length > 0) {
                // Get conversation thread for context
                const [sentThread] = await pool.execute(
                  `SELECT id, subject, body AS body_html, sent_at, 'sent' AS direction
                   FROM sent_emails WHERE prospect_id = ? ORDER BY sent_at DESC LIMIT 3`,
                  [prospectId]
                );
                const [recvThread] = await pool.execute(
                  `SELECT id, subject, body_text, received_at AS sent_at, 'received' AS direction
                   FROM received_emails WHERE prospect_id = ? ORDER BY received_at DESC LIMIT 3`,
                  [prospectId]
                );
                const thread = [...sentThread, ...recvThread]
                  .sort((a, b) => new Date(a.sent_at) - new Date(b.sent_at));

                const draft = await generateReplyDraft({
                  prospect: prospectRows[0],
                  agent,
                  incomingEmail: replyText,
                  thread,
                });

                await pool.execute(
                  'UPDATE received_emails SET ai_draft_reply = ? WHERE id = ?',
                  [draft, result.insertId]
                );

                console.log(`[AI] ${agent.name}: Draft reply generated for ${fromEmail} (${sentiment})`);
              }
            }

            // Meeting booking detection - check for Calendly/Cal.com confirmations
            const bookingPatterns = [
              /new event has been scheduled/i,
              /meeting confirmed/i,
              /confirmed for/i,
              /calendly\.com.*confirmed/i,
              /cal\.com.*confirmed/i,
              /booked a meeting/i,
              /appointment confirmed/i,
            ];
            const isBookingConfirmation = bookingPatterns.some(p => p.test(replyText));
            if (isBookingConfirmation || sentiment === 'meeting_request') {
              // Check if it's a real booking confirmation (has a date/time)
              if (isBookingConfirmation) {
                await pool.execute(
                  "UPDATE prospects SET status = 'booked', updated_at = NOW() WHERE id = ?",
                  [prospectId]
                );
                await pool.execute(
                  `UPDATE prospect_sequence_enrollment SET status = 'cancelled'
                   WHERE prospect_id = ? AND status IN ('active', 'paused')`,
                  [prospectId]
                );
                await pool.execute(
                  `INSERT INTO pipeline_events (prospect_id, from_status, to_status, agent_id, notes)
                   VALUES (?, 'replied', 'booked', ?, 'Auto-detected: meeting booking confirmation')`,
                  [prospectId, agent.id]
                );
                console.log(`[Booking] ${agent.name}: Meeting booked with ${fromEmail} (auto-detected)`);
              }
            }
          } catch (aiErr) {
            console.error(`[AI] Draft/sentiment failed for ${fromEmail}:`, aiErr.message);
          }
        })();
      } else {
        console.log(`[Inbox] ${agent.name}: New email from ${fromEmail} (not a known prospect)`);
      }

      // Mark as read in Microsoft so we don't process again
      try {
        await client
          .api(`/users/${mailbox}/messages/${msg.id}`)
          .update({ isRead: true });
      } catch (markErr) {
        // Non-fatal - we'll skip it next time via our DB dedup check
      }

      newEmails.push({
        id: result.insertId,
        from: fromEmail,
        subject: msg.subject,
        prospectId,
      });
    }
  } catch (err) {
    console.error(`[Inbox] Graph API error for ${agent.name} (${mailbox}):`, err.message);
  }

  return newEmails;
}

// Check for bounce/NDR emails and mark prospects as bounced
export async function checkBounces(agent) {
  const mailbox = agent.smtp_user || agent.email;
  if (!mailbox || agent.role === 'manual') return [];

  const client = getClient();
  const bounces = [];

  try {
    // Search for NDR/bounce emails in the last 48 hours
    const since = new Date();
    since.setHours(since.getHours() - 48);
    const sinceStr = since.toISOString();

    // Query for common NDR sender patterns and subjects
    const messages = await client
      .api(`/users/${mailbox}/mailFolders/Inbox/messages`)
      .filter(
        // Read/unread is NOT used to track what was handled: once Jonathan could open
        // the agent mailboxes in Outlook, reading an NDR hid it from this check
        // (Green Family Stores, 10 Oct 2026).  Handled NDRs are recorded in
        // bounce_ndrs_processed instead.
        `receivedDateTime ge ${sinceStr} and (` +
        `contains(from/emailAddress/address, 'mailer-daemon') or ` +
        `contains(from/emailAddress/address, 'postmaster') or ` +
        `contains(subject, 'Undeliverable') or ` +
        `contains(subject, 'Delivery Status Notification') or ` +
        `contains(subject, 'Mail delivery failed') or ` +
        `contains(subject, 'Returned mail') or ` +
        `contains(subject, 'delivery has failed') or ` +
        // Mimecast and newer Exchange NDRs: "Your message couldn't be delivered".
        // Not plain 'delivered' - that would also match "Delivered:" success receipts.
        `contains(subject, 'be delivered') or ` +
        `contains(subject, 'Undelivered')` +
        `)`
      )
      .select('id,subject,from,body,bodyPreview,receivedDateTime')
      .top(50)
      .get();

    await ensureBounceTable();
    for (const msg of messages.value) {
      const [done] = await pool.execute('SELECT 1 FROM bounce_ndrs_processed WHERE message_id = ?', [msg.id]);
      if (done.length > 0) continue;
      const markProcessed = () => pool.execute(
        'INSERT IGNORE INTO bounce_ndrs_processed (message_id, processed_at) VALUES (?, NOW())', [msg.id]
      ).catch(() => {});

      // Extract the bounced email address from the NDR body.  When that fails, or names
      // an address we never emailed (a forward, e.g. sb1fcu.org -> ardentcu.org), match
      // the NDR back to the prospect by address-in-body or by the original subject.
      let bouncedEmail = extractBouncedEmail(msg.body?.content || msg.bodyPreview || '', msg.subject || '');
      const [direct] = bouncedEmail
        ? await pool.execute('SELECT id FROM prospects WHERE email = ?', [bouncedEmail])
        : [[]];
      if (direct.length === 0) {
        const matched = await matchBounceToProspect(agent.id, msg.body?.content || msg.bodyPreview || '', msg.subject || '');
        if (matched) bouncedEmail = matched.email.toLowerCase();
      }
      if (!bouncedEmail) {
        // An NDR we can't auto-parse (e.g. mail-loop/routing errors with no recipient
        // in the body). Don't silently drop it — flag to the owner for manual review,
        // then mark read so we don't re-alert every tick.
        (async () => {
          try {
            await sendMail({
              fromEmail: mailbox,
              to: OWNER_ALERT_EMAIL,
              subject: `[Bounce — needs manual review] ${msg.subject || '(no subject)'}`,
              html: `<p><strong>A bounce/NDR arrived but the failed recipient could not be auto-extracted</strong>, so no cadence was stopped automatically. Please review this one by hand.</p>
                     <p><strong>Agent mailbox:</strong> ${mailbox}<br>
                     <strong>NDR subject:</strong> ${msg.subject || '(none)'}</p>
                     <p>Common cause: a routing/mail-loop error (e.g. "554 5.4.14 Hop count exceeded") that does not name the recipient.</p>`,
            });
          } catch (e) { console.error(`[Bounce] unparseable-NDR alert failed:`, e.message); }
        })();
        try { await client.api(`/users/${mailbox}/messages/${msg.id}`).update({ isRead: true }); } catch (e) { /* non-fatal */ }
        await markProcessed();
        continue;
      }

      // Check if already in exclusion list
      const [existing] = await pool.execute(
        'SELECT id FROM exclusion_list WHERE email = ?',
        [bouncedEmail]
      );
      if (existing.length > 0) {
        // Already handled - just mark as read
        try {
          await client.api(`/users/${mailbox}/messages/${msg.id}`).update({ isRead: true });
        } catch (e) { /* non-fatal */ }
        await markProcessed();
        continue;
      }

      // Find the prospect
      const [prospects] = await pool.execute(
        'SELECT id, status, first_name, last_name, company FROM prospects WHERE email = ?',
        [bouncedEmail]
      );

      if (prospects.length > 0) {
        const prospect = prospects[0];

        // Update prospect status to bounced
        await pool.execute(
          "UPDATE prospects SET status = 'bounced', updated_at = NOW() WHERE id = ?",
          [prospect.id]
        );

        // Cancel all active/paused sequences
        await pool.execute(
          `UPDATE prospect_sequence_enrollment SET status = 'cancelled'
           WHERE prospect_id = ? AND status IN ('active', 'paused')`,
          [prospect.id]
        );

        // Cancel partner enrollments too
        await pool.execute(
          `UPDATE partner_enrollments SET status = 'cancelled'
           WHERE prospect_id = ? AND status IN ('active', 'waiting_partner', 'paused')`,
          [prospect.id]
        );

        // Mark the sent email as bounced
        await pool.execute(
          `UPDATE sent_emails SET status = 'bounced'
           WHERE prospect_id = ? AND status = 'sent'
           ORDER BY sent_at DESC LIMIT 1`,
          [prospect.id]
        );

        // Log pipeline event
        await pool.execute(
          `INSERT INTO pipeline_events (prospect_id, from_status, to_status, agent_id, notes)
           VALUES (?, ?, 'bounced', ?, 'Auto-bounced: email undeliverable')`,
          [prospect.id, prospect.status, agent.id]
        );
      }

      // Add to exclusion list regardless of whether prospect was found
      await pool.execute(
        "INSERT INTO exclusion_list (email, reason, added_at) VALUES (?, 'bounced', NOW())",
        [bouncedEmail]
      );

      // FLAG: notify the owner that a bounce auto-stopped the cadence (non-blocking)
      (async () => {
        try {
          const p = prospects[0];
          const who = p ? `${[p.first_name, p.last_name].filter(Boolean).join(' ')} — ${p.company || ''}`.trim() : '(not a known prospect)';
          await sendMail({
            fromEmail: mailbox,
            to: OWNER_ALERT_EMAIL,
            subject: `[Bounce] ${bouncedEmail} — cadence auto-stopped`,
            html: `<p><strong>Bounce detected — cadence stopped automatically</strong></p>
                   <p><strong>Address:</strong> ${bouncedEmail}<br>
                   <strong>Prospect:</strong> ${who}<br>
                   <strong>Agent:</strong> ${agent.name}<br>
                   <strong>NDR subject:</strong> ${msg.subject || '(none)'}</p>
                   <p>All active and paused sequences for this address have been cancelled, the prospect is marked <strong>bounced</strong>, and the address was added to the exclusion list so it will not be emailed again.</p>`,
          });
        } catch (alertErr) {
          console.error(`[Bounce] owner alert failed for ${bouncedEmail}:`, alertErr.message);
        }
      })();

      // Mark NDR as read
      try {
        await client.api(`/users/${mailbox}/messages/${msg.id}`).update({ isRead: true });
      } catch (e) { /* non-fatal */ }

      await markProcessed();
      console.log(`[Bounce] ${agent.name}: ${bouncedEmail} removed (NDR detected)`);
      bounces.push(bouncedEmail);
    }
  } catch (err) {
    console.error(`[Bounce] Graph API error for ${agent.name} (${mailbox}):`, err.message);
  }

  return bounces;
}

let bounceTableReady = false;
async function ensureBounceTable() {
  if (bounceTableReady) return;
  await pool.execute(
    `CREATE TABLE IF NOT EXISTS bounce_ndrs_processed (
       message_id VARCHAR(255) PRIMARY KEY,
       processed_at DATETIME NOT NULL
     )`
  );
  bounceTableReady = true;
}

// Fallback when the NDR body doesn't yield a usable recipient: (1) an address this
// agent emailed in the last 30 days appears anywhere in the NDR, or (2) the NDR
// subject repeats the subject we sent ("Undeliverable: Introduction - X ...").
// Only a single unambiguous match counts.
async function matchBounceToProspect(agentId, body, subject) {
  const text = body.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').toLowerCase();
  const [recent] = await pool.execute(
    `SELECT DISTINCT p.id, p.email FROM sent_emails se JOIN prospects p ON p.id = se.prospect_id
     WHERE se.agent_id = ? AND se.sent_at >= NOW() - INTERVAL 30 DAY AND p.email IS NOT NULL`,
    [agentId]
  );
  const byAddress = recent.filter(p => text.includes(p.email.toLowerCase()));
  if (byAddress.length === 1) return byAddress[0];

  const original = subject
    .replace(/^\s*(undeliverable|undelivered mail returned to sender|delivery status notification \(failure\)|mail delivery failed|returned mail|delivery has failed)\s*:?\s*/i, '')
    .trim();
  if (original.length >= 8 && original !== subject.trim()) {
    const [bySubject] = await pool.execute(
      `SELECT DISTINCT p.id, p.email FROM sent_emails se JOIN prospects p ON p.id = se.prospect_id
       WHERE se.agent_id = ? AND se.subject = ? AND se.sent_at >= NOW() - INTERVAL 30 DAY`,
      [agentId, original]
    );
    if (bySubject.length === 1) return bySubject[0];
  }
  return null;
}

// Extract bounced email address from NDR body content
function extractBouncedEmail(body, subject) {
  // Strip HTML tags for easier parsing
  const text = body.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ');

  // Common patterns in NDR emails:
  // 1. "Delivery has failed to these recipients or groups: user@domain.com"
  // 2. "The following message to <user@domain.com> was undeliverable"
  // 3. "550 5.1.1 <user@domain.com>"
  // 4. "Original-Recipient: rfc822;user@domain.com"
  // 5. "Final-Recipient: rfc822;user@domain.com"
  // 6. Subject often contains the bounced address

  const patterns = [
    // Modern Office 365 NDR: "Your message to user@domain.com couldn't be delivered" / "wasn't delivered"
    /message to\s+<?([^\s<>]+@[^\s<>]+?)>?\s+(?:could\s*n['’]?t|could not|was\s*n['’]?t|was not|cannot|can['’]?t)\s+be\s+delivered/i,
    /Final-Recipient:\s*rfc822;\s*([^\s<>;]+@[^\s<>;]+)/i,
    /Original-Recipient:\s*rfc822;\s*([^\s<>;]+@[^\s<>;]+)/i,
    /Delivery.*?failed.*?<([^>]+@[^>]+)>/i,
    /undeliverable.*?<([^>]+@[^>]+)>/i,
    /rejected.*?<([^>]+@[^>]+)>/i,
    /550\s+\d\.\d\.\d\s+<?([^\s<>]+@[^\s<>]+)>?/i,
    /could\s+not\s+be\s+delivered\s+to[:\s]+<?([^\s<>,]+@[^\s<>,]+)>?/i,
    /recipients?\s+or\s+groups?[:\s]+<?([^\s<>,]+@[^\s<>,]+)>?/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const email = match[1].trim().toLowerCase();
      // Validate it looks like a real email and isn't a system address
      if (email.includes('@') && !email.includes('mailer-daemon') && !email.includes('postmaster')) {
        return email;
      }
    }
  }

  // Fallback: check subject line for email address
  const subjectMatch = subject.match(/<?([^\s<>]+@[^\s<>]+\.[a-z]{2,})>?/i);
  if (subjectMatch && subjectMatch[1]) {
    const email = subjectMatch[1].trim().toLowerCase();
    if (!email.includes('mailer-daemon') && !email.includes('postmaster')) {
      return email;
    }
  }

  // Last-resort fallback: first external email in the body that is NOT one of our
  // own sending domains or a system/provider address. In O365 NDRs the failed
  // recipient is the first such address. Prevents silently-skipped bounces.
  const ours = ['1cloudnow.com', '1cloudcommunications.com'];
  const systemy = ['mailer-daemon', 'postmaster', 'microsoft.com', 'office365', 'outlook.com', 'protection.outlook'];
  const all = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  for (const raw of all) {
    const email = raw.toLowerCase();
    if (ours.some(d => email.endsWith('@' + d) || email.includes('@' + d)) ) continue;
    if (systemy.some(s => email.includes(s))) continue;
    return email;
  }

  return null;
}

// Test inbox connection via Graph API
export async function testImapConnection(agent) {
  const mailbox = agent.smtp_user || agent.email;
  const client = getClient();
  try {
    await client.api(`/users/${mailbox}/mailFolders/Inbox`).select('displayName,totalItemCount').get();
    return { success: true, message: `Graph API inbox access verified for ${mailbox}` };
  } catch (err) {
    return { success: false, message: err.message };
  }
}
