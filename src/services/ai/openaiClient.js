const OpenAI = require('openai');
const env = require('../../config/env');

const client = new OpenAI({ apiKey: env.openai.apiKey });

const LANGUAGE_NAMES = { en: 'English', si: 'Sinhala', ta: 'Tamil' };

async function embedText(text) {
  const res = await client.embeddings.create({
    model: env.openai.embeddingModel,
    input: text,
  });
  return res.data[0].embedding;
}

async function embedBatch(texts) {
  const res = await client.embeddings.create({
    model: env.openai.embeddingModel,
    input: texts,
  });
  return res.data.map((d) => d.embedding);
}

async function generateAnswer({ systemPrompt, userMessage, contextChunks, language, history = [] }) {
  const contextBlock = contextChunks.map((c, i) => `[${i + 1}] ${c.content}`).join('\n\n');

  const messages = [
    { role: 'system', content: systemPrompt },
    // Recent turns of this conversation (excluding the current message,
    // which is added below) — so a vague follow-up like "what should I do
    // now?" is understood in context, not answered as a cold, standalone
    // question with no idea what "now" refers to.
    ...history.map((h) => ({ role: h.role, content: h.content })),
    {
      role: 'user',
      content:
        `Respond in language code: ${language}.\n\n` +
        `Context from R2L knowledge base (use only this to answer; if it does not contain the answer, say so and offer human handoff):\n${contextBlock}\n\n` +
        `User question: ${userMessage}`,
    },
  ];

  const completion = await client.chat.completions.create({
    model: env.openai.chatModel,
    messages,
    temperature: 0.3,
  });

  return completion.choices[0].message.content;
}

/**
 * Open (hybrid) answer: uses the approved knowledge base when it has
 * relevant material, and otherwise answers from the model's own knowledge.
 * `contextChunks` may be empty. The model ends its reply with [[HANDOFF]] when
 * a real person at R2L genuinely needs to take over (the caller strips it).
 */
async function generateOpenAnswer({ systemPrompt, userMessage, contextChunks = [], language, history = [] }) {
  const contextBlock = contextChunks.length
    ? contextChunks.map((c, i) => `[${i + 1}] ${c.content}`).join('\n\n')
    : '(no relevant approved material was found for this question)';

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    {
      role: 'user',
      content:
        `Respond in language code: ${language}.\n\n` +
        `Approved R2L knowledge base material:\n${contextBlock}\n\n` +
        `User message: ${userMessage}`,
    },
  ];

  const completion = await client.chat.completions.create({
    model: env.openai.chatModel,
    messages,
    temperature: 0.5,
  });

  return completion.choices[0].message.content;
}

async function detectLanguage(text) {
  if (/[\u0D80-\u0DFF]/.test(text)) return 'si';
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta';

  const completion = await client.chat.completions.create({
    model: env.openai.chatModel,
    messages: [
      {
        role: 'system',
        content: "Detect the primary language of the user's message. Reply with ONLY one code: en, si, or ta.",
      },
      { role: 'user', content: text },
    ],
    temperature: 0,
    max_tokens: 5,
  });

  const code = completion.choices[0].message.content.trim().toLowerCase();
  return ['en', 'si', 'ta'].includes(code) ? code : 'en';
}

const STYLE_NOTES = {
  si:
    'Write natural, correct, formal-but-plain written Sinhala (සිංහල) as used in Sri Lankan government and ' +
    'legal-aid notices. Do not transliterate English words letter by letter when a proper Sinhala word exists. ' +
    'Keep Act and Article numbers, years, phone numbers, URLs, email addresses and organisation abbreviations ' +
    '(R2L, HRCSL, IGP, JMO, LAC, CID, CERT) exactly as written.',
  ta:
    'Write natural, correct, formal-but-plain written Tamil (தமிழ்) as used in Sri Lankan government and ' +
    'legal-aid notices. Keep Act and Article numbers, years, phone numbers, URLs, email addresses and ' +
    'organisation abbreviations (R2L, HRCSL, IGP, JMO, LAC, CID, CERT) exactly as written.',
};

/** Generic translation, used both for query-bridging into the English KB and
 * for localizing onboarding/triage prompts into the user's chosen language. */
async function translateText(text, targetLanguageCode) {
  const targetName = LANGUAGE_NAMES[targetLanguageCode] || 'English';
  const styleNote = STYLE_NOTES[targetLanguageCode] ? ` ${STYLE_NOTES[targetLanguageCode]}` : '';

  const completion = await client.chat.completions.create({
    model: env.openai.chatModel,
    messages: [
      {
        role: 'system',
        content:
          `Translate the following text into ${targetName}. Preserve the full meaning and any ` +
          `specific terms (legal, medical, official names).${styleNote} ` +
          'Keep the original line breaks. Reply with ONLY the translated text, nothing else.',
      },
      { role: 'user', content: text },
    ],
    temperature: 0,
  });

  return completion.choices[0].message.content.trim();
}

/**
 * Translates a whole guidance document for display to a person in distress.
 * Stricter than translateText: it also drops the document's internal header
 * line and "User Situation" label (staff-facing scaffolding), and lays the
 * result out as short paragraphs separated by blank lines so the channel can
 * send it paragraph by paragraph. Uses OPENAI_TRANSLATION_MODEL.
 */
async function translateDocument(text, targetLanguageCode) {
  const targetName = LANGUAGE_NAMES[targetLanguageCode] || 'English';
  const styleNote = STYLE_NOTES[targetLanguageCode] ? ` ${STYLE_NOTES[targetLanguageCode]}` : '';

  const completion = await client.chat.completions.create({
    model: env.openai.translationModel,
    messages: [
      {
        role: 'system',
        content:
          `You prepare human-rights first-aid guidance for people in Sri Lanka, in ${targetName}. ` +
          `Translate the document into ${targetName}, keeping every instruction, legal reference, name and ` +
          `contact detail accurate.${styleNote}\n` +
          'Rules:\n' +
          '- Remove the document\'s internal header line (for example "R2L Digital Triage System — Knowledge ' +
          'Base Type: ...") and any "User Situation" label line. Never output them.\n' +
          '- Do not add introductions, summaries, or commentary.\n' +
          '- Put each distinct idea (the immediate advice, the legal basis, what to do now, the contacts) in its ' +
          'own short paragraph, with a blank line between paragraphs. Put each contact (name and number) on its ' +
          'own line inside the contacts paragraph.\n' +
          'Reply with ONLY the translated document.',
      },
      { role: 'user', content: text },
    ],
    temperature: 0,
  });

  return completion.choices[0].message.content.trim();
}

async function translateToEnglish(text, sourceLanguage) {
  if (sourceLanguage === 'en') return text;
  return translateText(text, 'en');
}

/**
 * Decides which R2L scenario a person's latest message is about, looking at
 * the recent conversation too. `catalog` is [{ key, label, category }].
 * Returns { scenario: <key>|null, confidence: 0-1 }, or null on any failure
 * (the caller then simply keeps the current scenario).
 */
async function classifyCase({ message, history = [], catalog, currentScenario }) {
  try {
    const list = catalog.map((c) => `${c.key} | ${c.category} | ${c.label}`).join('\n');
    const recent = history
      .slice(-4)
      .map((h) => `${h.role === 'user' ? 'Person' : 'Assistant'}: ${String(h.content).slice(0, 300)}`)
      .join('\n');
    const completion = await client.chat.completions.create({
      model: env.openai.chatModel,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You route messages sent to a Sri Lankan human-rights NGO helpline. Pick the ONE scenario from the list ' +
            'that best matches what the person is asking about RIGHT NOW (use earlier turns only for context). ' +
            'The person may change topic part-way through a chat — follow the new topic. ' +
            'If they are still on the current scenario, return its key. If the message is a greeting, thanks, or ' +
            'does not clearly fit any scenario, return null. ' +
            'Reply with JSON only: {"scenario": "<key or null>", "confidence": <0 to 1>}.\n\n' +
            `Scenarios (key | category | description):\n${list}`,
        },
        {
          role: 'user',
          content: `Current scenario: ${currentScenario || 'none'}\n\nRecent chat:\n${recent || '(none)'}\n\nLatest message: ${message}`,
        },
      ],
    });
    const parsed = JSON.parse(completion.choices[0].message.content);
    return { scenario: parsed.scenario || null, confidence: Number(parsed.confidence) || 0 };
  } catch (err) {
    return null;
  }
}

/**
 * Decides which knowledge-base section a person's problem belongs to.
 * sections: [{ id, en, describes }]. Returns { section, confidence } or null.
 */
async function classifySection({ message, history = [], sections, currentSection = null }) {
  try {
    const list = sections.map((s) => `${s.id} | ${s.en} | ${s.describes}`).join('\n');
    // Only what the person said — the bot's own replies would bias the choice.
    const recent = history
      .filter((h) => h.role === 'user')
      .slice(-5)
      .map((h) => `Person: ${String(h.content).slice(0, 500)}`)
      .join('\n');
    const completion = await client.chat.completions.create({
      model: env.openai.chatModel,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You route messages sent to a Sri Lankan human-rights NGO helpline to the right knowledge-base section. ' +
            'The person may write Sinhala, Tamil or English, including Sinhala/Tamil typed in English letters. ' +
            'Pick the ONE section that best matches the main problem the person is describing. Read what the PERSON said across the whole chat, ' +
            'not just the last line: short answers such as "yesterday on my way home" belong to the case already being discussed. ' +
            (currentSection
              ? `The case so far is section ${currentSection.id} (${currentSection.en}); keep it unless the person clearly starts a different problem. `
              : '') +
            'Judge by the kind of harm and who caused it (for example police hitting someone is section 1 even if it also hurt them physically). ' +
            'Choose "Other Fundamental & Human Rights" only when no more specific section fits. If someone is in immediate physical danger or threatened with violence right now, choose the emergency section. ' +
            'If the message is only a greeting/thanks or is not about any of these sections, return null. ' +
            'Reply with JSON only: {"section": <id number or null>, "confidence": <0 to 1>}.\n\n' +
            `Sections (id | name | covers):\n${list}`,
        },
        { role: 'user', content: `Recent chat:\n${recent || '(none)'}\n\nLatest message: ${message}` },
      ],
    });
    const parsed = JSON.parse(completion.choices[0].message.content);
    const id = Number(parsed.section);
    return { section: Number.isInteger(id) ? id : null, confidence: Number(parsed.confidence) || 0 };
  } catch (err) {
    return null;
  }
}

/**
 * Picks which approved R2L topic answers the person's problem.
 * `entries`: [{ n, title, question }]. Returns the chosen n, or null when no
 * topic fits (or when they are only asking a follow-up about the topic that was
 * already answered — `answeredTitle`).
 */
async function selectEntry({ text, history = [], entries, answeredTitle = null }) {
  try {
    const list = entries.map((e) => `${e.n} | ${e.title} | ${e.question}`).join('\n');
    const said = history
      .filter((h) => h.role === 'user')
      .slice(-5)
      .map((h) => `Person: ${String(h.content).slice(0, 500)}`)
      .join('\n');
    const completion = await client.chat.completions.create({
      model: env.openai.chatModel,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You match a person\'s problem to ONE approved guidance topic of a Sri Lankan human-rights NGO helpline. ' +
            'The person may write Sinhala, Tamil or English (also typed in English letters). Topics are listed as "number | title | a typical question". ' +
            'Choose the topic whose subject is exactly the problem the person describes (read everything the person said, not only the last line). ' +
            'Prefer the most specific topic; choose a general topic only when no specific one fits. ' +
            (answeredTitle
              ? `The topic "${answeredTitle}" has ALREADY been answered. If the latest message only asks a follow-up about that same topic, return null. `
              : '') +
            'If no topic fits, or the message is not a problem to solve (thanks, greeting, a question about R2L itself), return null. ' +
            'Reply with JSON only: {"topic": <number or null>, "confidence": <0 to 1>}.\n\n' +
            `Topics:\n${list}`,
        },
        { role: 'user', content: `What the person said:\n${said || '(nothing earlier)'}\n\nLatest message: ${text}` },
      ],
    });
    const parsed = JSON.parse(completion.choices[0].message.content);
    const n = Number(parsed.topic);
    if (!Number.isInteger(n) || !entries.some((e) => e.n === n)) return null;
    return (Number(parsed.confidence) || 0) >= 0.4 ? n : null;
  } catch (err) {
    return null;
  }
}

/** Phone numbers, e-mail addresses and links in a text, normalised for comparison. */
function contactTokens(text) {
  const found = String(text).match(/https?:\/\/[^\s)]+|[\w.+-]+@[\w-]+\.[\w.-]+|\d[\d ]{2,}\d|\b\d{3,4}\b/g) || [];
  return [...new Set(found.map((s) => s.replace(/[\s.,;:)]+$/g, '').replace(/\s+/g, '').toLowerCase()))].filter((s) => s.length >= 3);
}

/** Contact details present in the guidance but missing from the answer. */
function missingContacts(guidance, answer) {
  const have = String(answer).replace(/\s+/g, '').toLowerCase();
  return contactTokens(guidance).filter((tok) => !have.includes(tok));
}

/**
 * Gives the person approved R2L guidance in their language, keeping every
 * fact, number and link exactly, and choosing the parts that fit their situation.
 */
async function presentEntryOnce({ guidance, mode = 'initial', language, text, history = [], extra = null, today = null, mustInclude = [] }) {
  const said = history
    .filter((h) => h.role === 'user')
    .slice(-4)
    .map((h) => `- ${String(h.content).slice(0, 400)}`)
    .join('\n');
  const completion = await client.chat.completions.create({
    model: env.openai.chatModel,
    temperature: 0.2,
    max_tokens: 1800,
    messages: [
      {
        role: 'system',
        content:
          'You are the assistant of Right to Life (R2L), a Sri Lankan human-rights NGO. Below is APPROVED R2L guidance. ' +
          `Give it to the person in ${LANGUAGE_NAMES[language] || 'English'}, in a warm, calm, plain tone.\n` +
          'RULES\n' +
          '- Use ONLY what is in the guidance. Never invent or change facts, laws, organisations, phone numbers, e-mail addresses or links. ' +
          'Copy every phone number, e-mail address and link EXACTLY and keep all of them.\n' +
          (mode === 'initial'
            ? '- The first answer must cover, FOR THIS PERSON\'S CASE: (1) the immediate steps, (2) EVERY organisation that can be complained to, each with its phone numbers, e-mail and link, ' +
              '(3) how to make the complaint and what to include, and (4) the FULL list of evidence and documents to keep. Leave a part out only when it clearly does not apply to this case.\n'
            : '') +
          '- Keep the order and numbering of the steps. Do not summarise away steps, organisations or contact numbers. The answer must be COMPLETE: every important step, organisation, phone number and the list of evidence in the guidance must appear.\n' +
          `- TIMING. Today's date is ${today || 'unknown'}. Work out from everything the person said WHEN it happened. ` +
          'If it happened just now, today, yesterday or in the last few days: put the urgent steps first (safety, medical care, evidence that can still be saved, complaining at once) and leave out steps that only apply to a later stage. ' +
          'If it happened a while ago (weeks, months or years): leave out steps that are only for right now (for example emergency medical care, or being in custody at this moment), say honestly that some evidence may no longer be available, ' +
          'and clearly point out any time limit or deadline for legal action given in the guidance or in the ADDITIONAL INFORMATION (for example that a deadline may already have passed, and that they should get legal advice at once about what is still possible), together with the complaint routes that still work. ' +
          'If the person did not say when it happened, answer in the normal way and do not guess a time.\n' +
          '- If the guidance has parts for different situations (for example still in custody vs. released), give the part that fits what the person said; ' +
          'if it is not clear which applies, give each part under a short label.\n' +
          (mode === 'initial'
            ? '- Start with ONE short, caring sentence acknowledging what the person described (do not state legal conclusions), then the guidance.\n'
            : '- This is the FOLLOW-UP information the person asked for. Start directly with the content, no greeting.\n') +
          '- Do NOT end with a question or an offer; the system adds that itself.\n' +
          '- Plain text for a chat app: short paragraphs, numbered steps, no markdown symbols (no #, no **).\n\n' +
          (mustInclude.length ? `YOUR PREVIOUS ANSWER LEFT OUT THESE CONTACT DETAILS. Include each one that applies to this case: ${mustInclude.join(', ')}\n\n` : '') +
          `GUIDANCE:\n${guidance}` +
          (extra && mode === 'initial' ? `\n\nADDITIONAL INFORMATION (use ONLY for time limits/deadlines or when the incident was in the past; otherwise do not include it):\n${extra}` : ''),
      },
      { role: 'user', content: `What the person has told us:\n${said || '(nothing yet)'}\n\nLatest message: ${text}` },
    ],
  });
  return completion.choices[0].message.content.trim();
}


/** presentEntryOnce, plus one retry if the answer dropped many phone numbers or links. */
async function presentEntry(args) {
  const first = await presentEntryOnce(args);
  const source = args.mode === 'initial' || !args.mode ? args.guidance : args.guidance;
  const missing = missingContacts(source, first);
  const total = contactTokens(source).length;
  if (total === 0 || missing.length / total <= 0.35) return first;
  try {
    const second = await presentEntryOnce({ ...args, mustInclude: missing });
    return missingContacts(source, second).length < missing.length ? second : first;
  } catch (err) {
    return first;
  }
}

module.exports = {
  missingContacts,
  selectEntry,
  presentEntry,
  classifySection,
  classifyCase,
  embedText,
  embedBatch,
  generateAnswer,
  generateOpenAnswer,
  detectLanguage,
  translateText,
  translateDocument,
  translateToEnglish,
};
