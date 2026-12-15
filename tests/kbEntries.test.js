// R2L's structured Q&A documents: parsing, ingestion, and the
// "initial answer -> need more? -> follow-up" conversation.
jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/config/queue', () => ({ enqueueIngestion: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());
jest.mock('../src/services/rag/retrievalService', () => ({ retrieveRelevantChunks: jest.fn() }));
jest.mock('../src/services/rag/qdrantClient', () => ({
  ensureCollection: jest.fn().mockResolvedValue(),
  upsertPoints: jest.fn().mockResolvedValue(),
  deletePointsByDocumentId: jest.fn().mockResolvedValue(),
}));

const os = require('os');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const mockDb = require('./helpers/mockDb');
const openaiClient = require('../src/services/ai/openaiClient');
const qdrant = require('../src/services/rag/qdrantClient');
const { retrieveRelevantChunks } = require('../src/services/rag/retrievalService');
const { parseQaDocument } = require('../src/services/rag/qaParser');
const { ingestDocument } = require('../src/services/rag/ingestService');
const { handleIncomingMessage } = require('../src/services/channels/messageHandler');

const DOC = [
  '01A | පොලිස් පහරදීම හා වධහිංසාව',
  'ප්‍රශ්නය : මට පොලිසියෙන් ගැහුවා. මම මොකද කරන්න ඕනේ?',
  'පිළිතුර',
  'ඔබ පොලිස් පහරදීමකට ලක්ව ඇත්නම් එය 11 වැනි ව්‍යවස්ථාව උල්ලංඝනය කිරීමකි.',
  '1. වෛද්‍ය ප්‍රතිකාර ඉල්ලන්න.',
  'HRCSL: 1996 / 011 250 5575.',
  'ප්‍රශ්නය : ඔබට තව දුරටත් තොරතුරු අවශ්‍යද?',
  'ඉදිරි නීතිමය ක්‍රියාමාර්ග',
  'මූලික අයිතිවාසිකම් පෙත්සම මාසයක් ඇතුළත ඉදිරිපත් කරන්න.',
  '06. වැඩිදුර සහාය – Right to Life',
  '011 266 9100',
].join('\n');

const DOC_NO_DETAIL = ['04C | පාරිසරික හානි', 'ප්‍රශ්නය : වන අලි අපේ ගෙවල් විනාශ කරනවා.', 'පිළිතුර', 'වනජීවී කාර්යාලයට දැනුම් දෙන්න. 1992.'].join('\n');

describe('parseQaDocument', () => {
  it('splits the initial answer from the follow-up and drops the "need more?" marker', () => {
    const e = parseQaDocument(DOC);
    expect(e).toMatchObject({ code: '01A', title: 'පොලිස් පහරදීම හා වධහිංසාව' });
    expect(e.question).toMatch(/^මට පොලිසියෙන් ගැහුවා/);
    expect(e.initial).toMatch(/HRCSL: 1996/);
    expect(e.initial).not.toMatch(/පෙත්සම/);
    expect(e.initial).not.toMatch(/^පිළිතුර$/m);
    expect(e.detail).toMatch(/පෙත්සම/);
    expect(e.detail).toMatch(/011 266 9100/);
    expect(e.detail).not.toMatch(/තව දුරටත් තොරතුරු/);
  });

  it('splits at the "next steps" heading when there is no marker, and allows no follow-up', () => {
    const noMarker = DOC.replace(/ප්‍රශ්නය : ඔබට තව දුරටත්[^\n]*\n/, '');
    expect(parseQaDocument(noMarker).detail).toMatch(/^ඉදිරි නීතිමය ක්‍රියාමාර්ග/);
    expect(parseQaDocument(DOC_NO_DETAIL).detail).toBeNull();
  });

  it('returns null for documents that are not in this shape', () => {
    expect(parseQaDocument('R2L | ආයතනික සම්බන්ධතා\nලිපිනය : Colombo')).toBeNull();
    expect(parseQaDocument('just some text\nmore text\neven more')).toBeNull();
  });
});

describe('ingestion of a Q&A document', () => {
  beforeEach(() => { mockDb.__reset(); jest.clearAllMocks(); });

  it('stores the initial and follow-up answers whole, tagged, and keeps the follow-up out of ordinary search', async () => {
    const file = path.join(os.tmpdir(), `qa-${uuidv4()}.txt`);
    fs.writeFileSync(file, DOC);
    const id = uuidv4();
    await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'01A','${file.replace(/\\/g, '/')}','txt','si','pending',1)`, [id]);
    openaiClient.embedBatch.mockImplementation(async (texts) => texts.map(() => new Array(8).fill(0.1)));

    const r = await ingestDocument(id);
    expect(r.chunkCount).toBe(2);
    const { rows } = await mockDb.query('SELECT stage, entry_code, entry_title, content FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [id]);
    expect(rows.map((x) => x.stage)).toEqual(['initial', 'detail']);
    expect(rows[0]).toMatchObject({ entry_code: '01A' });
    expect(rows[0].content).toMatch(/HRCSL/);
    expect(rows[1].content).toMatch(/පෙත්සම/);
    // what is embedded carries the topic and the question
    expect(openaiClient.embedBatch.mock.calls[0][0][0]).toMatch(/^පොලිස් පහරදීම හා වධහිංසාව\nමට පොලිසියෙන් ගැහුවා/);
    const points = qdrant.upsertPoints.mock.calls[0][0];
    expect(points.map((p) => p.payload.stage)).toEqual(['initial', 'detail']);
    fs.unlinkSync(file);
  });
});

describe('conversation: initial answer, then the follow-up on request', () => {
  let police; let detailChunk;
  const send = (id = '94776660000') => (text) => handleIncomingMessage({ channel: 'whatsapp', externalId: id, text });

  async function seed() {
    police = uuidv4();
    await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'01A','/x','docx','si','processed',1)`, [police]);
    const e = parseQaDocument(DOC);
    const ini = uuidv4(); detailChunk = uuidv4();
    await mockDb.query(`INSERT INTO document_chunks (id, document_id, chunk_index, content, stage, entry_code, entry_title, entry_question) VALUES ($1,$2,0,$3,'initial','01A',$4,$5)`, [ini, police, e.initial, e.title, e.question]);
    await mockDb.query(`INSERT INTO document_chunks (id, document_id, chunk_index, content, stage, entry_code, entry_title, entry_question) VALUES ($1,$2,1,$3,'detail','01A',$4,$5)`, [detailChunk, police, e.detail, e.title, e.question]);
  }

  beforeEach(async () => {
    mockDb.__reset(); jest.clearAllMocks();
    await mockDb.query(`UPDATE settings SET value = 'false' WHERE key = 'ask_details_first'`);
    openaiClient.detectLanguage.mockResolvedValue('si');
    openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
    openaiClient.selectEntry.mockResolvedValue(1);
    retrieveRelevantChunks.mockResolvedValue([]);
    await seed();
  });

  it('gives the initial answer, offers more, and holds the follow-up back', async () => {
    const r = await send()('පොලිසියෙන් මට ගැහුවා');
    expect(r.reply).toMatch(/^\[initial\]/);
    expect(r.reply).toMatch(/HRCSL: 1996/);
    expect(r.reply).not.toMatch(/පෙත්සම/); // the follow-up is NOT part of the first answer
    expect(r.reply).toMatch(/තව දුරටත් තොරතුරු අවශ්‍යද\?/);
    expect(r.stage).toBe('awaiting_detail');
    expect(r.options).toBeUndefined(); // no buttons — the person types freely
    expect(openaiClient.generateOpenAnswer).not.toHaveBeenCalled();
    // the dashboard can show which document answered it
    const { rows } = await mockDb.query(`SELECT answer_meta FROM messages WHERE sender_type = 'ai' ORDER BY created_at DESC LIMIT 1`);
    const meta = typeof rows[0].answer_meta === 'string' ? JSON.parse(rows[0].answer_meta) : rows[0].answer_meta;
    expect(meta).toMatchObject({ basis: 'knowledge_base', entryStage: 'initial', entryCode: '01A' });
    expect(meta.sources[0]).toMatchObject({ documentId: police, section: 1 });
  });

  it('"yes" gives the follow-up from the same topic', async () => {
    const send1 = send('94776660001');
    await send1('පොලිසියෙන් මට ගැහුවා');
    openaiClient.selectEntry.mockClear();
    const r = await send1('ඔව්');
    expect(r.reply).toMatch(/^\[detail\]/);
    expect(r.reply).toMatch(/පෙත්සම/);
    expect(r.reply).toMatch(/011 266 9100/);
    expect(r.stage).toBe('in_chat');
    expect(openaiClient.selectEntry).not.toHaveBeenCalled();
  });

  it('"no" ends the topic politely and does not send the follow-up', async () => {
    const send1 = send('94776660002');
    await send1('පොලිසියෙන් මට ගැහුවා');
    const r = await send1('නැහැ');
    expect(r.reply).toMatch(/වෙනත් ප්‍රශ්නයක්/);
    expect(r.reply).not.toMatch(/පෙත්සම/);
    expect(r.stage).toBe('in_chat');
  });

  it('a real question instead of yes/no is answered normally, with the topic as context', async () => {
    const send1 = send('94776660003');
    await send1('පොලිසියෙන් මට ගැහුවා');
    openaiClient.selectEntry.mockResolvedValue(null); // a follow-up about the same topic
    openaiClient.generateOpenAnswer.mockResolvedValue('Answer from the topic.');
    const r = await send1('පෙත්සම ඉදිරිපත් කරන්නේ කොහොමද?');
    expect(r.reply).toBe('Answer from the topic.');
    const prompt = openaiClient.generateOpenAnswer.mock.calls[0][0];
    expect(JSON.stringify(prompt)).toMatch(/පෙත්සම/); // the follow-up text was available as context
  });

  it('tells the AI today\'s date and passes the follow-up text so timing (yesterday vs long ago) can be handled', async () => {
    await send('94776660006')('ඊයේ පොලිසියෙන් මට ගැහුවා');
    const args = openaiClient.presentEntry.mock.calls[0][0];
    expect(args.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(args.extra).toMatch(/පෙත්සම/);
    expect(args.mode).toBe('initial');
  });

  it('a topic without a follow-up asks nothing more', async () => {
    const id = uuidv4(); const ch = uuidv4();
    await mockDb.query(`UPDATE documents SET section = 5 WHERE id = $1`, [police]);
    await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'04C','/x','docx','si','processed',1)`, [id]);
    await mockDb.query(`INSERT INTO document_chunks (id, document_id, chunk_index, content, stage, entry_code, entry_title, entry_question) VALUES ($1,$2,0,'වනජීවී 1992','initial','04C','පාරිසරික','වන අලි')`, [ch, id]);
    const r = await send('94776660004')('අලි ගෙවල් කඩනවා');
    expect(r.reply).toMatch(/වනජීවී 1992/);
    expect(r.reply).not.toMatch(/තව දුරටත් තොරතුරු අවශ්‍යද/);
    expect(r.stage).toBe('in_chat');
  });

  it('only topics of the identified section (and 7/8) are offered to the matcher', async () => {
    const other = uuidv4(); const ch = uuidv4();
    await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'03C','/x','docx','si','processed',3)`, [other]);
    await mockDb.query(`INSERT INTO document_chunks (id, document_id, chunk_index, content, stage, entry_code, entry_title, entry_question) VALUES ($1,$2,0,'EPF','initial','03C','වැටුප්','වැටුප්')`, [ch, other]);
    await send('94776660005')('පොලිසියෙන් මට ගැහුවා');
    const offered = openaiClient.selectEntry.mock.calls[0][0].entries.map((e) => e.title);
    expect(offered).toEqual(['පොලිස් පහරදීම හා වධහිංසාව']);
  });
});
