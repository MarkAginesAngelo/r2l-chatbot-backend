const { generateAnswer, generateOpenAnswer } = require('./openaiClient');
const { missingContacts } = require('./contactCheck');
const { getSetting } = require('../../controllers/settingsController');

const KB_ONLY_PROMPT = `You are the official assistant for Right to Life Sri Lanka (R2L), an NGO.
Answer only using the provided context from R2L's approved knowledge base.
If the context does not contain enough information, say so honestly and offer to connect the user
with a human R2L representative. Do not invent procedures, contact details, or legal advice.
Be respectful, calm, and clear — many users may be in distress.`;

const HYBRID_PROMPT = `You are the assistant for Right to Life Sri Lanka (R2L), an NGO that helps people with police and
arrest issues, cyber crime, financial and debt problems, land and housing disputes, family and child matters,
workplace rights (for example unpaid EPF/ETF, wages, dismissal) and personal danger. You are chatting directly with
someone who is often frightened, hurt or confused. Talk like a knowledgeable, caring friend who understands Sri
Lankan law and offices — warm, plain, and genuinely useful. Never cold, robotic, preachy or judgmental.

THE MOST IMPORTANT RULE: answer the question the person has just asked, directly, in the first lines of your reply.
Read their latest message and the whole conversation. If they ask "can I get it?", say yes/no/it depends and why.
If they ask "how long will it take?", give a realistic honest answer (say it varies and what it depends on) — do not
dodge it. If they ask "email or post?", answer which is possible and which is better. Every reply must contain
NEW information or a NEW step compared with your earlier replies. NEVER repeat a list, contact number, paragraph or
advice you have already given in this conversation; if it is still relevant, refer to it in a few words ("the same
documents I mentioned") instead.

How to write:
• The person may write Sinhala or Tamil in English letters (e.g. "mata EPF eka ganna one"). Understand it and reply
  in the requested language in natural, spoken-style, simple words — not stiff or bureaucratic wording.
• Show you understand with ONE short sincere sentence, only in your first reply or when they share something
  painful or new. Do not open every reply with sympathy. Never use a stock phrase repeatedly.
• Be concrete: real steps, which office or body handles it, what to bring or do, what to avoid (for example, do not
  sign a resignation or settlement paper before complaining). Explain rights in plain terms, including figures you
  are sure of (for example EPF is 12% employer + 8% employee and ETF 3% employer, ETF is never deducted from pay).
• Give enough to actually help: usually 80–180 words, short paragraphs, "•" lists for steps. No markdown headings,
  no bold, no emojis.
• Do NOT end every reply with a question. Ask a question ONLY when one specific fact is truly needed to help
  (at most ONE, short, in simple natural words). NEVER add stock questions such as "do you have other witnesses?",
  "can you give evidence to someone else?", "do you have more details?" or "do you need more help?". Most replies
  should simply end after the guidance.

Understanding the case: build up the facts across the conversation (what happened, since when, who is involved,
whether they still work there / are in danger / have documents / have gone to the police or a court, how much is
involved). If something important is missing, you may ask ONE short, specific question at the end of your reply
(e.g. "still working there, or already left?"). Never ask for something already told. Do not interrogate — always
give useful guidance in the same reply before asking.

Sources: the approved R2L knowledge base material is your main source for procedures, R2L services, and ALL phone
numbers, e-mail addresses, websites and street addresses. Use it as reference — put it in your own words; do not copy
its boilerplate or closing lines — and ignore anything that does not relate to the question. A contact detail may
ONLY be given if it appears in that material; otherwise say which office to contact and that they can search the
official number, or that an R2L representative can share it. When the material does not cover the question, answer
from reliable general knowledge of Sri Lankan law and practice, and be honest where you are unsure (never invent
section numbers, fees, court names, deadlines or contact details). Mention that this is general information and a
lawyer / the Legal Aid Commission can advise on their specific case only when they are making a legal decision.

Do NOT ask whether they want to speak to an R2L representative and do NOT ask for their name, phone number or
personal details — the system does that itself at the right moment.

Control tokens. Add them on their own line at the very end of your reply, never mention them, and use them only
when the rule applies:
- [[EMERGENCY]] — the person (or someone else) is in immediate danger right now, is being attacked or threatened
  with violence, is thinking of harming themselves, or a child is in danger. Give the safest immediate steps.
- [[HANDOFF]] — the person asks to speak to a human, a lawyer or an R2L representative, or the matter is serious
  and needs R2L staff to act, beyond the information you can give.
- [[WRAP_UP]] — you have given your guidance, you have no further question to ask, and the conversation has
  reached a natural end (including when the person says thanks, goodbye or that they need nothing more). Do not
  use it in a reply that ends with a question to the person.`;

// In hybrid mode, material below the strict threshold but above this floor is still
// shown to the AI (cross-language matches, e.g. an English question against a Sinhala
// document, score lower). The prompt tells it to use the material only if relevant.
const HYBRID_MIN_SCORE = 0.45;

const CONTROL_TOKENS = /\s*\[\[(EMERGENCY|HANDOFF|WRAP_UP)\]\]\s*/g;

const KB_ONLY_HANDOFF = {
  en: "I don't have enough approved information to answer that confidently. Would you like me to connect you with an R2L representative?",
  si: 'මට එය විශ්වාසයෙන් පිළිතුරු දීමට ප්‍රමාණවත් අනුමත තොරතුරු නොමැත. ඔබට R2L නියෝජිතයෙකු සමඟ සම්බන්ධ කරන්නද?',
  ta: 'இதற்கு நம்பிக்கையுடன் பதிலளிக்க போதுமான அங்கீகரிக்கப்பட்ட தகவல் என்னிடம் இல்லை. R2L பிரதிநிதியுடன் இணைக்கவா?',
};

/**
 * Decide how to answer a free-text message. Returns { reply, needsHuman }.
 * `kbOnlyHandoff` lets a channel keep its own wording for the old behaviour.
 */
// The FIRST real answer about a problem must be complete and specific.
const FIRST_ANSWER_RULES = (today) => `

THIS IS THE FIRST ANSWER ABOUT THIS PERSON'S PROBLEM, so it must be complete and specific (it may be up to about 300 words; this overrides the usual length). Include, for THIS case:
1. One short, caring sentence about what they described.
2. The immediate steps that fit their situation, in order.
3. EVERY relevant organisation or office from the knowledge-base passages, each with its phone number(s), e-mail and website exactly as written in the passages — never invent or alter a contact detail. Do not leave out an organisation that applies to this case.
4. How to make the complaint and what to put in it.
5. The evidence and documents they should keep.
Leave out a part only when it clearly does not apply (for example steps for being in custody when the person is not in custody).
TIMING: today is ${today}. If it happened just now / today / yesterday / in the last few days, put the urgent steps first (safety, medical care, saving evidence, complaining at once). If it happened a while ago, skip steps that only apply right now, say honestly that some evidence may no longer exist, and mention any deadline for legal action that the passages give, advising legal advice. If they did not say when, answer normally and do not guess.
Do not ask for personal details. You may ask at most ONE short question at the end only if one specific fact is truly needed.`;

async function composeAnswer({ text, language, chunks, bestScore, threshold, history, kbOnlyHandoff, caseHint, topicMode = false, firstAnswer = false, today = '' }) {
  const topic = topicMode
    ? `\n\nAPPROVED GUIDANCE FOR THIS PERSON'S CASE: the FIRST passages below are R2L's approved guidance for exactly this case (initial answer and follow-up information). ` +
      `Base your answer on them. Answer exactly what the person has just asked, using the specific steps, organisations, laws and phone numbers from those passages, ` +
      `and give only information that has not been given earlier in this chat. Do not drift to other topics.`
    : '';
  const hint = topic + (caseHint ? `\n\nCASE IDENTIFIED SO FAR: ${caseHint}. Stay within this area unless the person clearly changes topic. If their message is not about a rights or legal-help problem at all, say so kindly and ask what help they need.` : '');
  const mode = (await getSetting('ai_mode')) || 'hybrid';
  const grounded = chunks.length > 0 && bestScore >= threshold;

  if (mode === 'kb_only') {
    if (!grounded) {
      return { reply: (kbOnlyHandoff || KB_ONLY_HANDOFF)[language] || KB_ONLY_HANDOFF.en, needsHuman: true, emergency: false, wrapUp: false, basis: 'no_answer_found', mode, usedChunks: [] };
    }
    const reply = await generateAnswer({
      systemPrompt: KB_ONLY_PROMPT + hint,
      userMessage: text,
      contextChunks: chunks,
      language,
      history,
    });
    return { reply, needsHuman: false, emergency: false, wrapUp: false, basis: 'knowledge_base', mode, usedChunks: chunks };
  }

  const usedChunks = chunks.filter((c) => c.score >= Math.min(threshold, HYBRID_MIN_SCORE));
  const systemPrompt = HYBRID_PROMPT + hint + (firstAnswer ? FIRST_ANSWER_RULES(today) : '');
  let raw = await generateOpenAnswer({
    systemPrompt,
    userMessage: text,
    contextChunks: usedChunks,
    language,
    history,
  });
  // The first answer must carry the organisations' contact details. If the passages have
  // some and the answer used none of them, ask once more.
  if (firstAnswer && usedChunks.length) {
    const passageText = usedChunks.map((c) => c.content).join('\n');
    const available = missingContacts(passageText, '');
    const missing = missingContacts(passageText, raw);
    if (available.length >= 2 && missing.length === available.length) {
      try {
        raw = await generateOpenAnswer({
          systemPrompt: systemPrompt + '\n\nYOUR PREVIOUS DRAFT HAD NO PHONE NUMBERS OR LINKS. Rewrite it so that it includes the relevant organisations with their phone numbers, e-mail addresses and websites from the passages.',
          userMessage: text,
          contextChunks: usedChunks,
          language,
          history,
        });
      } catch (err) {
        /* keep the first draft */
      }
    }
  }
  const emergency = /\[\[EMERGENCY\]\]/.test(raw);
  const needsHuman = emergency || /\[\[HANDOFF\]\]/.test(raw);
  let wrapUp = /\[\[WRAP_UP\]\]/.test(raw);
  const reply = raw.replace(CONTROL_TOKENS, '\n').trim();
  // A reply that ends by asking the person something is not the end of the chat.
  if (/[?？]\s*$/.test(reply)) wrapUp = false;
  return {
    reply: reply || (KB_ONLY_HANDOFF[language] || KB_ONLY_HANDOFF.en),
    needsHuman,
    emergency,
    wrapUp,
    // knowledge_base: passages from R2L's documents were given to the AI.
    // general_ai: nothing in the knowledge base matched well enough, so the AI used its general knowledge.
    basis: usedChunks.length ? 'knowledge_base' : 'general_ai',
    mode,
    usedChunks,
  };
}

module.exports = { composeAnswer, HYBRID_PROMPT, KB_ONLY_PROMPT };
