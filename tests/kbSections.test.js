// The 8-section knowledge base, the one-off "tell me more" question, and the
// periodic "anything else?" check-in.
jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/config/queue', () => ({ enqueueIngestion: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());
jest.mock('../src/services/rag/retrievalService', () => ({ retrieveRelevantChunks: jest.fn() }));
jest.mock('../src/services/rag/qdrantClient', () => ({ deletePointsByDocumentId: jest.fn().mockResolvedValue() }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const app = require('../src/app');
const env = require('../src/config/env');
const openaiClient = require('../src/services/ai/openaiClient');
const mockDb = require('./helpers/mockDb');
const { retrieveRelevantChunks } = require('../src/services/rag/retrievalService');
const { handleIncomingMessage } = require('../src/services/channels/messageHandler');
const { SECTIONS } = require('../src/services/rag/sections');

const hit = () => ({ score: 0.95, documentId: uuidv4(), chunkId: uuidv4(), title: 'Doc', content: 'KB TEXT' });
const wa = (id = '94771110000') => (text) => handleIncomingMessage({ channel: 'whatsapp', externalId: id, text });
const convo = async () => (await mockDb.query('SELECT * FROM conversations ORDER BY created_at DESC LIMIT 1')).rows[0];
const setSetting = (key, value) => mockDb.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [key, JSON.stringify(value)]);
const addDoc = async (section, status = 'processed') => {
  const id = uuidv4();
  await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1, 'd', '/x', 'txt', 'en', $2, $3)`, [id, status, section]);
  return id;
};

beforeEach(() => {
  mockDb.__reset();
  jest.clearAllMocks();
  openaiClient.detectLanguage.mockResolvedValue('en');
  openaiClient.translateToEnglish.mockImplementation(async (t) => t);
  openaiClient.generateOpenAnswer.mockResolvedValue('Here is what you can do.');
  openaiClient.classifySection.mockResolvedValue(null);
  retrieveRelevantChunks.mockResolvedValue([hit()]);
});

describe('section-based retrieval', () => {
  it('searches only the documents of the identified section plus sections 7 and 8', async () => {
    const labour = await addDoc(3);
    const contacts = await addDoc(8);
    const general = await addDoc(7);
    const police = await addDoc(1);
    await addDoc(3, 'failed'); // not processed -> never searched
    openaiClient.classifySection.mockResolvedValue({ section: 3, confidence: 0.9 });
    await wa()('My employer has not paid my EPF');

    const [, options] = retrieveRelevantChunks.mock.calls[0];
    const ids = options.filter.should.map((c) => c.match.value).sort();
    expect(ids).toEqual([labour, contacts, general].sort());
    expect(ids).not.toContain(police);
    expect(await convo()).toMatchObject({ section: 3, category: 'financial' });
  });

  it('follows the person when they move to a different section', async () => {
    await addDoc(1); await addDoc(2);
    const send = wa('94771110001');
    openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
    await send('The police beat me');
    expect(await convo()).toMatchObject({ section: 1, category: 'police' });
    openaiClient.classifySection.mockResolvedValue({ section: 2, confidence: 0.9 });
    await send('Also someone is blackmailing me online');
    expect(await convo()).toMatchObject({ section: 2, category: 'cyber' });
  });

  it('keeps the current section when the classifier is unsure', async () => {
    await addDoc(1);
    const send = wa('94771110002');
    openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
    await send('The police beat me');
    openaiClient.classifySection.mockResolvedValue({ section: 3, confidence: 0.3 });
    await send('ok and then?');
    expect((await convo()).section).toBe(1);
  });

  it('searches the whole knowledge base when no document is filed in that section yet', async () => {
    await addDoc(2);
    openaiClient.classifySection.mockResolvedValue({ section: 5, confidence: 0.9 });
    await wa()('My husband hits me');
    const [, options] = retrieveRelevantChunks.mock.calls[0];
    expect(options.filter).toBeUndefined();
  });

  it('never falls back to other sections, even when its own section has nothing relevant', async () => {
    await addDoc(5); await addDoc(1);
    openaiClient.classifySection.mockResolvedValue({ section: 5, confidence: 0.9 });
    retrieveRelevantChunks.mockResolvedValue([{ ...hit(), score: 0.1 }]);
    await wa()('What are my rights when arrested?');
    expect(retrieveRelevantChunks.mock.calls.length).toBeGreaterThan(0);
    retrieveRelevantChunks.mock.calls.forEach((c) => expect(c[1].filter).toBeDefined());
  });

  it('police case: details answer is searched in section 1 (+7, 8) only', async () => {
    const police = await addDoc(1); const labour = await addDoc(3); const rights = await addDoc(7); const contact = await addDoc(8);
    await setSetting('ask_details_first', true);
    const send = wa('94775550000');
    openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
    const first = await send('police attacked me without any reason');
    expect(first.stage).toBe('awaiting_details');
    const r = await send('yesterday when I was coming home the police hit me for no reason');
    expect(r.reply).toBe('Here is what you can do.');
    const ids = retrieveRelevantChunks.mock.calls[0][1].filter.should.map((c) => c.match.value).sort();
    expect(ids).toEqual([police, rights, contact].sort());
    expect(ids).not.toContain(labour);
  });

  it('tells the AI which case area was identified', async () => {
    await addDoc(4);
    openaiClient.classifySection.mockResolvedValue({ section: 4, confidence: 0.9 });
    await wa()('They want to evict us from our land');
    // composeAnswer appends the hint to the system prompt
    const prompt = openaiClient.generateOpenAnswer.mock.calls[0][0].systemPrompt;
    expect(prompt).toMatch(/CASE IDENTIFIED SO FAR: Land, Housing & Environmental Rights/);
  });
});

describe('the one-off "tell me more" question after the greeting', () => {
  beforeEach(async () => {
    await setSetting('ask_details_first', true);
  });

  it('greeting -> problem -> asks for details once -> answers the details', async () => {
    const send = wa('94772220000');
    const hi = await send('hi');
    expect(hi.reply).toMatch(/Right to Life Sri Lanka/);
    expect(hi.stage).toBe('awaiting_problem');

    openaiClient.classifySection.mockResolvedValue({ section: 3, confidence: 0.9 });
    const problem = await send('my HR did not pay my EPF');
    expect(problem.reply).toMatch(/explain in more detail what happened/);
    expect(problem.reply).not.toMatch(/Right to Life Sri Lanka/); // greeting already sent
    expect(problem.stage).toBe('awaiting_details');
    expect(openaiClient.generateOpenAnswer).not.toHaveBeenCalled();
    expect((await convo()).section).toBe(3);

    const details = await send('10 years, no EPF, no documents given');
    expect(details.reply).toBe('Here is what you can do.');
    expect(details.stage).toBe('in_chat');
    // the question is asked only once
    const more = await send('how long will it take');
    expect(more.reply).toBe('Here is what you can do.');
  });

  it('a first message that already describes the problem gets the greeting, then the question', async () => {
    const r = await wa('94772220001')('my HR did not pay my EPF');
    expect(r.replyParts).toHaveLength(2);
    expect(r.replyParts[0]).toMatch(/ආයුබෝවන්/);
    expect(r.replyParts[1]).toMatch(/in more detail/);
  });

  it('asks in the language the person wrote in', async () => {
    openaiClient.detectLanguage.mockResolvedValue('si');
    const r = await wa('94772220002')('මගේ EPF ගෙවලා නැහැ');
    expect(r.replyParts[1]).toMatch(/තවදුරටත් පැහැදිලි කළ හැකිද/);
  });

  it('skips the question for someone in immediate danger', async () => {
    openaiClient.classifySection.mockResolvedValue({ section: 6, confidence: 0.95 });
    openaiClient.generateOpenAnswer.mockResolvedValue('Go somewhere safe now.\n[[EMERGENCY]]');
    const r = await wa('94772220003')('he is going to kill me tonight');
    expect(r.reply).toMatch(/Go somewhere safe now/);
    expect(r.needsHuman).toBe(true);
  });

  it('can be switched off in Settings', async () => {
    await setSetting('ask_details_first', false);
    const r = await wa('94772220004')('my HR did not pay my EPF');
    expect(r.reply).toBe('Here is what you can do.');
  });
});

describe('"anything else?" check-in', () => {
  it('yes keeps chatting and restarts the count; no moves on to the R2L representative question', async () => {
    const send = wa('94773330000');
    let r;
    for (let i = 0; i < 4; i += 1) r = await send(`question ${i}`);
    expect(r.stage).toBe('awaiting_more');

    const yes = await send('yes');
    expect(yes.reply).toMatch(/what else you need help with/);
    expect(yes.stage).toBe('in_chat');
    for (let i = 0; i < 3; i += 1) r = await send(`next question ${i}`);
    expect(r.reply).not.toMatch(/anything else/i); // count restarted
    r = await send('one more');
    expect(r.stage).toBe('awaiting_more');

    const no = await send('no');
    expect(no.reply).toMatch(/speak with an R2L representative\?/);
    expect(no.stage).toBe('awaiting_handoff');
    expect((await convo()).handoff_status).toBe('asked');
  });

  it('a real question instead of yes/no is just answered', async () => {
    const send = wa('94773330001');
    for (let i = 0; i < 4; i += 1) await send(`question ${i}`);
    const r = await send('what documents do I need to bring?');
    expect(r.reply).toBe('Here is what you can do.');
  });

  it('is not asked once the person has answered the representative question', async () => {
    openaiClient.generateOpenAnswer.mockResolvedValueOnce('Take photos.\n[[WRAP_UP]]');
    const send = wa('94773330002');
    await send('thanks, that is all');
    await send('no');
    let r;
    for (let i = 0; i < 6; i += 1) r = await send(`later question ${i}`);
    expect(r.reply).not.toMatch(/anything else/i);
  });
});

describe('knowledge-base documents and sections', () => {
  const auth = async () => {
    const { rows } = await mockDb.query(`SELECT id FROM roles WHERE name = 'admin'`);
    const id = uuidv4();
    await mockDb.query(`INSERT INTO admin_users (id, name, email, password_hash, role_id) VALUES ($1, 'A', 'a@x.org', 'x', $2)`, [id, rows[0].id]);
    return { Authorization: `Bearer ${jwt.sign({ id, role: 'admin', email: 'a@x.org', name: 'A' }, env.jwt.secret)}` };
  };

  it('has the eight sections in the agreed order', () => {
    expect(SECTIONS.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(SECTIONS[7].en).toMatch(/Contact Details/);
  });

  it('files an uploaded document under the chosen section and lists it', async () => {
    const headers = await auth();
    const up = await request(app).post('/api/documents').set(headers).field('section', '3').field('title', 'EPF guide').attach('file', Buffer.from('hello'), 'epf.txt');
    expect(up.status).toBe(202);
    const list = await request(app).get('/api/documents').set(headers);
    expect(list.body.documents[0]).toMatchObject({ title: 'EPF guide', section: 3 });
  });

  it('rejects a section outside 1-8', async () => {
    const headers = await auth();
    const up = await request(app).post('/api/documents').set(headers).field('section', '9').attach('file', Buffer.from('x'), 'a.txt');
    expect(up.status).toBe(400);
  });

  it('moves a document to another section without reprocessing it', async () => {
    const headers = await auth();
    const id = await addDoc(1);
    const res = await request(app).patch(`/api/documents/${id}`).set(headers).send({ section: 7 });
    expect(res.status).toBe(200);
    expect(res.body.section).toBe(7);
    const bad = await request(app).patch(`/api/documents/${id}`).set(headers).send({ section: 12 });
    expect(bad.status).toBe(400);
  });
});
