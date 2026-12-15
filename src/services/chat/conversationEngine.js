const { v4: uuidv4 } = require('uuid');
const db = require('../../config/db');
const { retrieveRelevantChunks } = require('../rag/retrievalService');
const { detectLanguage, translateToEnglish } = require('../ai/openaiClient');
const { getSetting } = require('../../controllers/settingsController');
const { notifyStaff } = require('../../config/socket');
const { classifySection, selectEntry, presentEntry, translateText } = require('../ai/openaiClient');
const { TOPIC_SECTIONS, getSection, isValidSection } = require('../rag/sections');
const { sectionFilter, searchQueries, listEntries, getEntryStage } = require('../rag/sectionSearch');
const { buildReplyParts } = require('../triage/replyFormatter');
const { buildEmergencyMessage } = require('../triage/messages');
const { composeAnswer } = require('../ai/answerPolicy');
const { widenToAllDocuments } = require('../rag/generalFallback');
const { GREETING, t, yesNoOptions, parseYesNo, isSkip, isGreetingOnly } = require('./flowMessages');

/**
 * The one conversation flow used by the website, WhatsApp and Messenger.
 *
 * There are no language or category menus. The person just writes; the bot
 * works out the language and the case from what they say, answers from the
 * knowledge base (and the AI's general knowledge), and asks follow-up
 * questions where needed. Near the end it:
 *   1. asks whether they want to speak with an R2L representative
 *      (handoff_status: asked -> requested | declined), and
 *   2. if so, asks for consent to share personal details and then collects
 *      them one at a time (consent_status: asked -> granted | declined).
 *
 * `stage` values: greeting | in_chat | awaiting_handoff | awaiting_consent |
 *                 collect_name | collect_phone | collect_age | collect_location
 *
 * New conversations go: greeting -> awaiting_problem (person describes what happened)
 * -> awaiting_details (bot asks once for more detail) -> in_chat. Every few
 * messages the bot asks "anything else?" (awaiting_more); a "no" leads to the
 * representative question.
 */

// Instead of ending every answer with "anything else?", check in only every few messages.
const MORE_HELP_AFTER_TURNS = 4;
const SECTION_MIN_CONFIDENCE = 0.6;

const CONTACT_STEPS = {
  collect_name: { field: 'name', ask: 'askName' },
  collect_phone: { field: 'contact_phone', ask: 'askPhone' },
  collect_age: { field: 'age', ask: 'askAge' },
  collect_location: { field: 'location', ask: 'askLocation' },
};

// ---------------------------------------------------------------------------
// small data helpers
// ---------------------------------------------------------------------------
const CONVERSATION_FIELDS = ['stage', 'language', 'category', 'scenario', 'section', 'kb_entry', 'turns_since_check', 'status', 'handoff_status', 'consent_status', 'client_id'];

async function setConversation(conversation, patch) {
  const keys = Object.keys(patch).filter((k) => CONVERSATION_FIELDS.includes(k));
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 1}`);
  await db.query(`UPDATE conversations SET ${sets.join(', ')}, updated_at = now() WHERE id = $${keys.length + 1}`, [
    ...keys.map((k) => patch[k]),
    conversation.id,
  ]);
  for (const k of keys) conversation[k] = patch[k];
}

async function storeMessage(conversationId, senderType, content, language, chunkIds = [], answerMeta = null) {
  await db.query(
    `INSERT INTO messages (id, conversation_id, sender_type, content, language, retrieved_chunk_ids, answer_meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [uuidv4(), conversationId, senderType, content, language, chunkIds, answerMeta ? JSON.stringify(answerMeta) : null]
  );
}

async function getRecentMessages(conversationId, limit = 12) {
  const { rows } = await db.query(
    `SELECT sender_type, content FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [conversationId, limit]
  );
  return rows.reverse().map((r) => ({ role: r.sender_type === 'user' ? 'user' : 'assistant', content: r.content }));
}

async function logMessageSent(conversation, channel, language) {
  await db.query(
    `INSERT INTO analytics_events (id, event_type, channel, language, conversation_id)
     VALUES ($1, 'message_sent', $2, $3, $4)`,
    [uuidv4(), channel, language, conversation.id]
  );
}

// ---------------------------------------------------------------------------
// language
// ---------------------------------------------------------------------------
async function resolveLanguage(conversation, text) {
  if (/[඀-෿]/.test(text)) return 'si';
  if (/[஀-௿]/.test(text)) return 'ta';
  // A short reply ("yes", "ok", "34") says nothing about language — keep the
  // one already established.
  if (conversation.language && String(text).trim().length <= 12) return conversation.language;
  return detectLanguage(text);
}

// ---------------------------------------------------------------------------
// handoff + client record
// ---------------------------------------------------------------------------
async function requestHumanHandoff(conversation, channel, language, lastMessage, priority = 'normal') {
  const { rows } = await db.query(
    `SELECT id FROM human_handoffs WHERE conversation_id = $1 AND status != 'resolved' LIMIT 1`,
    [conversation.id]
  );
  await setConversation(conversation, { status: 'needs_human', handoff_status: 'requested' });
  if (rows[0]) {
    if (priority === 'emergency') {
      await db.query(`UPDATE human_handoffs SET priority = 'emergency' WHERE id = $1`, [rows[0].id]);
    }
    return;
  }
  await db.query(
    `INSERT INTO human_handoffs (id, conversation_id, status, priority) VALUES ($1, $2, 'pending', $3)`,
    [uuidv4(), conversation.id, priority]
  );
  notifyStaff('handoff:requested', {
    conversationId: conversation.id,
    channel,
    language,
    lastMessage,
    requestedAt: new Date().toISOString(),
    ...(priority === 'emergency' && { priority: 'emergency' }),
  });
}

/** The client row for this conversation, created (and linked) on demand. */
async function ensureClient(conversation) {
  if (conversation.client_id) {
    const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [conversation.client_id]);
    if (rows[0]) return rows[0];
  }
  const { rows } = await db.query(
    `INSERT INTO clients (id, preferred_language) VALUES ($1, $2) RETURNING *`,
    [uuidv4(), conversation.language || 'en']
  );
  await setConversation(conversation, { client_id: rows[0].id });
  return rows[0];
}

const CLIENT_COLUMNS = ['name', 'contact_phone', 'age', 'location'];
async function saveClientField(conversation, column, value) {
  if (!CLIENT_COLUMNS.includes(column)) throw new Error(`Unsupported client column ${column}`);
  const client = await ensureClient(conversation);
  await db.query(`UPDATE clients SET ${column} = $1, updated_at = now() WHERE id = $2`, [value, client.id]);
}

// ---------------------------------------------------------------------------
// flow stages (handoff question, consent, personal details)
// ---------------------------------------------------------------------------
function result(conversation, { reply, stage, language, needsHuman, options }) {
  return {
    reply,
    replyParts: buildReplyParts(reply, 'in_chat'),
    conversationId: conversation.id,
    needsHuman: Boolean(needsHuman),
    stage,
    language,
    options,
  };
}

function nextContactStep(stage, channel) {
  if (stage === 'collect_name') return channel === 'whatsapp' ? 'collect_age' : 'collect_phone';
  if (stage === 'collect_phone') return 'collect_age';
  if (stage === 'collect_age') return 'collect_location';
  return null; // after location -> done
}

function promptFor(step, language) {
  return `${t(CONTACT_STEPS[step].ask, language)} ${t('skipHint', language)}`;
}

/** Records the consent decision and moves on to the first question. */
async function startConsentAnswer(conversation, channel, language, answer) {
  if (answer === 'no') {
    await setConversation(conversation, { consent_status: 'declined', stage: 'in_chat' });
    return result(conversation, { reply: t('consentDeclined', language), stage: 'in_chat', language });
  }
  const client = await ensureClient(conversation);
  const phoneForWhatsApp = channel === 'whatsapp' ? client.phone : null;
  await db.query(
    `UPDATE clients SET consent_given_at = now(), contact_phone = COALESCE($1, contact_phone), updated_at = now() WHERE id = $2`,
    [phoneForWhatsApp, client.id]
  );
  await setConversation(conversation, { consent_status: 'granted', stage: 'collect_name' });
  return result(conversation, { reply: promptFor('collect_name', language), stage: 'collect_name', language });
}

async function handleFlowStage(conversation, text, channel, language) {
  const stage = conversation.stage;

  if (stage === 'awaiting_handoff') {
    const answer = parseYesNo(text);
    if (!answer) return null; // not a clear yes/no — treat as an ordinary message
    if (answer === 'no') {
      await setConversation(conversation, { handoff_status: 'declined', stage: 'in_chat' });
      return result(conversation, { reply: t('handoffDeclined', language), stage: 'in_chat', language });
    }
    await requestHumanHandoff(conversation, channel, language, text);
    const parts = [t('handoffAck', language)];
    if (conversation.consent_status === 'not_asked') {
      parts.push(t('consentQuestion', language));
      await setConversation(conversation, { stage: 'awaiting_consent', consent_status: 'asked' });
      return result(conversation, {
        reply: parts.join('\n\n'),
        stage: 'awaiting_consent',
        language,
        needsHuman: true,
        options: yesNoOptions(language),
      });
    }
    await setConversation(conversation, { stage: 'in_chat' });
    return result(conversation, { reply: parts.join('\n\n'), stage: 'in_chat', language, needsHuman: true });
  }

  if (stage === 'awaiting_detail') {
    const answer = parseYesNo(text);
    if (!answer) return null; // a real question instead — answer it normally
    if (answer === 'no') {
      await setConversation(conversation, { stage: 'in_chat' });
      return result(conversation, { reply: t('moreInfoDeclined', language), stage: 'in_chat', language });
    }
    const detail = await getEntryStage(conversation.kb_entry, 'detail');
    if (!detail) {
      await setConversation(conversation, { stage: 'in_chat' });
      return result(conversation, { reply: t('moreHelpYes', language), stage: 'in_chat', language });
    }
    const recent = await getRecentMessages(conversation.id, 12);
    const reply = await presentEntry({ guidance: detail.content, mode: 'detail', language, text, history: recent.slice(0, -1) });
    await setConversation(conversation, { stage: 'in_chat', turns_since_check: 0 });
    const out = result(conversation, { reply, stage: 'in_chat', language });
    out.meta = entryMeta({ chunkId: detail.chunkId, documentId: conversation.kb_entry, title: detail.title, content: detail.content, section: detail.section }, 'detail', conversation);
    return out;
  }

  if (stage === 'awaiting_more') {
    const answer = parseYesNo(text);
    if (!answer) return null;
    if (answer === 'yes') {
      await setConversation(conversation, { stage: 'in_chat', turns_since_check: 0 });
      return result(conversation, { reply: t('moreHelpYes', language), stage: 'in_chat', language });
    }
    // Nothing more to ask: move on to offering an R2L representative.
    await setConversation(conversation, { stage: 'awaiting_handoff', handoff_status: 'asked' });
    return result(conversation, {
      reply: t('handoffQuestion', language),
      stage: 'awaiting_handoff',
      language,
      options: yesNoOptions(language),
    });
  }

  if (stage === 'awaiting_consent') {
    const answer = parseYesNo(text);
    if (!answer) return null;
    return startConsentAnswer(conversation, channel, language, answer);
  }

  if (CONTACT_STEPS[stage]) {
    const { field } = CONTACT_STEPS[stage];
    const raw = String(text).trim();
    const skipped = isSkip(raw);

    if (!skipped) {
      if (field === 'contact_phone') {
        const digits = raw.replace(/[\s\-()+.]/g, '');
        if (!/^\d{7,15}$/.test(digits)) {
          return result(conversation, { reply: t('badPhone', language), stage, language });
        }
        await saveClientField(conversation, field, raw.replace(/\s+/g, ' ').slice(0, 40));
      } else if (field === 'age') {
        const m = raw.match(/\d{1,3}/);
        const age = m ? Number(m[0]) : NaN;
        if (!(age >= 1 && age <= 120)) {
          return result(conversation, { reply: t('badAge', language), stage, language });
        }
        await saveClientField(conversation, field, age);
      } else {
        await saveClientField(conversation, field, raw.slice(0, 100));
      }
    }

    const next = nextContactStep(stage, channel);
    if (next) {
      await setConversation(conversation, { stage: next });
      return result(conversation, { reply: promptFor(next, language), stage: next, language });
    }
    await setConversation(conversation, { stage: 'in_chat' });
    return result(conversation, { reply: t('detailsDone', language), stage: 'in_chat', language });
  }

  return null;
}

// ---------------------------------------------------------------------------
// an ordinary conversational turn
// ---------------------------------------------------------------------------
async function retrieveContext(conversation, text, language, priorTurns, { minTopK = 0 } = {}) {
  const topK = Math.max(Number(await getSetting('retrieval_top_k')) || 5, minTopK);
  const threshold = await getSetting('low_confidence_threshold');
  const retrievalQuery = await translateToEnglish(text, language);

  // What the person has said so far (their own words only — the bot's earlier
  // replies would pull the search toward whatever it already talked about).
  const personContext = priorTurns
    .filter((h) => h.role === 'user')
    .slice(-3)
    .map((h) => h.content)
    .join(' ');
  const contextualQuery = personContext ? `${personContext} ${retrievalQuery}` : retrievalQuery;

  // Work out which of the 8 knowledge-base sections this problem belongs to.
  const found = await classifySection({
    message: text,
    history: priorTurns,
    sections: TOPIC_SECTIONS,
    currentSection: conversation.section ? getSection(conversation.section) : null,
  });
  if (found?.section && found.confidence >= SECTION_MIN_CONFIDENCE && isValidSection(found.section) && found.section !== 8 && found.section !== conversation.section) {
    const sec = getSection(found.section);
    await setConversation(conversation, { section: sec.id, category: sec.legacyCategory, scenario: null, kb_entry: null });
  }

  const filter = await sectionFilter(conversation.section);
  const queries = language === 'en' ? [contextualQuery] : [contextualQuery, text];
  // Sinhala typed in English letters ("mata policeyn gahuwa") matches the
  // Sinhala documents poorly; also search with the same words in Sinhala script.
  if (language === 'si' && /[A-Za-z]{3,}/.test(text)) {
    try {
      const sinhala = await translateText(`${personContext} ${text}`.trim(), 'si');
      if (sinhala) queries.push(sinhala);
    } catch (err) {
      /* the other queries still run */
    }
  }

  let chunks = await searchQueries(queries, { limit: topK, filter });
  let bestScore = chunks[0]?.score ?? 0;

  // Once the case is identified, answers come ONLY from its own section plus
  // the shared sections 7 and 8 — never from other topic sections. Only when
  // the case is not identified yet (or the section has no documents at all)
  // is the whole knowledge base searched.
  if (!filter) {
    ({ chunks, bestScore } = await widenToAllDocuments({
      query: contextualQuery,
      originalText: text,
      language,
      topK,
      chunks,
      bestScore,
      threshold,
    }));
  }

  return { chunks, bestScore, threshold };
}

function entryMeta(entry, stage, conversation) {
  return {
    basis: 'knowledge_base',
    mode: 'approved_topic',
    entryStage: stage,
    entryCode: entry.code || null,
    section: conversation.section || null,
    emergency: false,
    handoff: false,
    sources: [
      {
        documentId: entry.documentId || null,
        chunkId: entry.chunkId || null,
        title: entry.title || null,
        score: 1,
        curated: false,
        section: entry.section || null,
        excerpt: String(entry.content || '').slice(0, 400),
      },
    ],
  };
}

/**
 * If the person's problem matches one of R2L's approved Q&A topics (in their
 * section or the shared sections 7/8), answer with that topic's INITIAL answer
 * and offer the follow-up. Returns null when no topic fits, so the ordinary
 * answer path runs.
 */
async function tryEntryAnswer(conversation, text, language, priorTurns) {
  if (conversation.section === 6) return null;
  const entries = await listEntries(conversation.section);
  conversation._topicInfo = { available: entries.length, matched: null };
  if (entries.length === 0) return null;

  const answered = entries.find((e) => e.documentId === conversation.kb_entry);
  const n = await selectEntry({
    text,
    history: priorTurns,
    entries: entries.map((e) => ({ n: e.n, title: e.title, question: e.question })),
    answeredTitle: answered?.title || null,
  });
  const entry = entries.find((e) => e.n === n);
  if (!entry) return null;
  conversation._topicInfo.matched = entry.code;
  // the topic decides the section when the classifier had not
  if (!conversation.section && entry.section) {
    const sec = getSection(entry.section);
    if (sec) await setConversation(conversation, { section: sec.id, category: sec.legacyCategory });
  }

  const detail = await getEntryStage(entry.documentId, 'detail');
  const reply = await presentEntry({
    guidance: entry.content,
    mode: 'initial',
    language,
    text,
    history: priorTurns,
    extra: detail?.content || null,
    today: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date()),
  });
  const parts = [reply];
  let stage = 'in_chat';
  let options; // no buttons: the person simply types what they need
  if (detail) {
    parts.push(t('moreInfoQuestion', language));
    stage = 'awaiting_detail';
  }
  await setConversation(conversation, { stage, kb_entry: entry.documentId, turns_since_check: 0 });
  const full = parts.join('\n\n');
  await storeMessage(conversation.id, 'ai', full, language, [entry.chunkId], entryMeta(entry, 'initial', conversation));
  return { ...result(conversation, { reply: full, stage, language, options }), stored: true };
}

async function conversationTurn(conversation, text, channel, language) {
  const recent = await getRecentMessages(conversation.id, 12);
  const priorTurns = recent.slice(0, -1); // the current message is already stored
  // Has the bot already given a real (not fixed-message) answer in this conversation?
  const { rows: aiRows } = await db.query(`SELECT answer_meta FROM messages WHERE conversation_id = $1 AND sender_type = 'ai'`, [conversation.id]);
  const answeredBefore = aiRows.some((r) => {
    try {
      const m = typeof r.answer_meta === 'string' ? JSON.parse(r.answer_meta) : r.answer_meta;
      return m && (m.basis === 'knowledge_base' || m.basis === 'general_ai');
    } catch (err) {
      return false;
    }
  });
  const firstAnswer = !answeredBefore;
  const retrieved = await retrieveContext(conversation, text, language, priorTurns, { minTopK: firstAnswer ? 8 : 0 });
  const { bestScore, threshold } = retrieved;
  let { chunks } = retrieved;

  const topicsMode = (await getSetting('kb_mode')) === 'topics';
  const viaTopic = topicsMode ? await tryEntryAnswer(conversation, text, language, priorTurns) : null;
  if (viaTopic) return viaTopic;

  // A follow-up about the topic already answered: that topic's full text
  // (initial + follow-up) is the best context for it.
  const topicMode = topicsMode && Boolean(conversation.kb_entry);
  if (topicMode) {
    const known = [];
    for (const stage of ['initial', 'detail']) {
      const c = await getEntryStage(conversation.kb_entry, stage);
      if (c) known.push({ score: 1, documentId: conversation.kb_entry, chunkId: c.chunkId, title: c.title, content: c.content });
    }
    // the topic's own text first, then at most two other passages (e.g. R2L contact details)
    chunks = [...known, ...chunks.filter((c) => c.documentId !== conversation.kb_entry).slice(0, 2)];
  } else if (topicsMode) {
    chunks = chunks.slice(0, 3); // a few focused passages, not five whole documents
  }

  const answer = await composeAnswer({
    text,
    language,
    chunks,
    bestScore: Math.max(bestScore, chunks[0]?.score ?? 0),
    threshold,
    history: priorTurns,
    kbOnlyHandoff: undefined,
    caseHint: conversation.section ? getSection(conversation.section)?.en : null,
    topicMode,
    firstAnswer,
    today: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date()),
  });

  const parts = [answer.reply];
  let stage = 'in_chat';
  let options;
  let needsHuman = false;

  if (answer.emergency) {
    await setConversation(conversation, { category: 'danger', scenario: null, section: 6 });
    await requestHumanHandoff(conversation, channel, language, text, 'emergency');
    parts.push(await buildEmergencyMessage(language));
    needsHuman = true;
  } else if (answer.needsHuman) {
    await requestHumanHandoff(conversation, channel, language, text);
    parts.push(t('handoffAck', language));
    needsHuman = true;
  }

  if (needsHuman) {
    if (conversation.consent_status === 'not_asked') {
      parts.push(t('consentQuestion', language));
      stage = 'awaiting_consent';
      options = yesNoOptions(language);
      await setConversation(conversation, { consent_status: 'asked' });
    }
  } else if (conversation.handoff_status === 'not_asked') {
    const turns = (conversation.turns_since_check || 0) + 1;
    const endsWithQuestion = /[?？]\s*$/.test(answer.reply);
    if (answer.wrapUp) {
      // The person is finished: offer an R2L representative.
      parts.push(t('handoffQuestion', language));
      stage = 'awaiting_handoff';
      options = yesNoOptions(language);
      await setConversation(conversation, { handoff_status: 'asked', turns_since_check: 0 });
    } else if (turns >= MORE_HELP_AFTER_TURNS && !endsWithQuestion) {
      parts.push(t('moreHelpQuestion', language));
      stage = 'awaiting_more';
      options = yesNoOptions(language);
      await setConversation(conversation, { turns_since_check: 0 });
    } else {
      await setConversation(conversation, { turns_since_check: turns });
    }
  }

  await setConversation(conversation, { stage });
  const reply = parts.join('\n\n');
  const used = answer.usedChunks || [];
  // which section each source document is filed under (shown in the dashboard)
  const sectionByDoc = new Map();
  const docIds = [...new Set(used.map((c) => c.documentId).filter(Boolean))];
  if (docIds.length) {
    try {
      const { rows } = await db.query(
        `SELECT id, section FROM documents WHERE id IN (${docIds.map((_, i) => `$${i + 1}`).join(', ')})`,
        docIds
      );
      rows.forEach((r) => sectionByDoc.set(r.id, r.section));
    } catch (err) {
      /* the section label is informational only */
    }
  }
  await storeMessage(conversation.id, 'ai', reply, language, used.map((c) => c.chunkId).filter(Boolean), {
    basis: answer.basis || 'general_ai',
    mode: answer.mode,
    bestScore: Number(bestScore.toFixed(3)),
    threshold,
    section: conversation.section || null,
    topics: conversation._topicInfo || null,
    emergency: !!answer.emergency,
    handoff: !!answer.needsHuman,
    sources: used.map((c) => ({
      documentId: c.documentId || null,
      chunkId: c.chunkId || null,
      title: c.title || null,
      score: Number((c.score ?? 0).toFixed(3)),
      curated: !c.documentId,
      section: sectionByDoc.get(c.documentId) || null,
      excerpt: String(c.content || '').slice(0, 400),
    })),
  });
  return { ...result(conversation, { reply, stage, language, needsHuman, options }), stored: true };
}

// ---------------------------------------------------------------------------
// intake: the person's first description of their problem
// ---------------------------------------------------------------------------
/**
 * Right after the greeting, once, ask the person to explain what happened in
 * more detail — a fuller description lets us identify the case and answer
 * accurately. Someone in immediate danger skips this and gets help at once
 * (returns null so the normal answer path handles the emergency).
 */
async function handleIntake(conversation, text, channel, language, firstContact) {
  const found = await classifySection({ message: text, history: [], sections: TOPIC_SECTIONS, currentSection: null });
  const sectionId = found?.section && found.confidence >= SECTION_MIN_CONFIDENCE && isValidSection(found.section) ? found.section : null;

  if (sectionId === 6) return null; // emergency — answer straight away

  if (sectionId) {
    const sec = getSection(sectionId);
    await setConversation(conversation, { section: sec.id, category: sec.legacyCategory });
  }
  await setConversation(conversation, { stage: 'awaiting_details' });

  const ask = t('askDetails', language);
  const out = result(conversation, { reply: firstContact ? `${GREETING}\n\n${ask}` : ask, stage: 'awaiting_details', language });
  out.replyParts = firstContact ? [GREETING, ask] : [ask];
  return out;
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------
/**
 * `conversation` is the conversation row and the person's message is already
 * stored. Returns { reply, replyParts, conversationId, needsHuman, stage,
 * language, options } and stores the bot's reply.
 */
async function processUserMessage({ conversation, text, channel }) {
  const language = await resolveLanguage(conversation, text);
  if (language !== conversation.language) await setConversation(conversation, { language });

  let out = null;
  const stage = conversation.stage;

  if ((stage === 'greeting' || stage === 'awaiting_problem') && isGreetingOnly(text)) {
    await setConversation(conversation, { stage: 'awaiting_problem' });
    out = result(conversation, { reply: GREETING, stage: 'awaiting_problem', language });
    out.replyParts = [GREETING];
  } else if ((stage === 'greeting' || stage === 'awaiting_problem') && (await getSetting('ask_details_first')) !== false) {
    out = await handleIntake(conversation, text, channel, language, stage === 'greeting');
    if (!out) await setConversation(conversation, { stage: 'in_chat' });
  } else if (['awaiting_handoff', 'awaiting_consent', 'awaiting_more', 'awaiting_detail', ...Object.keys(CONTACT_STEPS)].includes(stage)) {
    out = await handleFlowStage(conversation, text, channel, language);
    if (!out) await setConversation(conversation, { stage: 'in_chat' }); // ordinary message after all
  } else if (stage === 'awaiting_details' || stage === 'greeting' || stage === 'awaiting_problem') {
    await setConversation(conversation, { stage: 'in_chat' }); // their details (or the extra question is off): answer now
  }

  if (!out) {
    out = await conversationTurn(conversation, text, channel, language);
  } else {
    await storeMessage(conversation.id, 'ai', out.reply, language, out.meta?.sources?.map((s) => s.chunkId).filter(Boolean) || [], out.meta || { basis: 'system_message', sources: [] });
  }

  delete out.stored;
  delete out.meta;
  notifyStaff('conversation:message', { conversationId: conversation.id, senderType: 'ai', content: out.reply });
  await logMessageSent(conversation, channel, language);
  return out;
}

module.exports = { processUserMessage };
