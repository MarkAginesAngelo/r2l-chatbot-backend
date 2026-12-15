// The check that stops an answer from silently dropping phone numbers/links.
const { missingContacts } = require('../src/services/ai/openaiClient');

const GUIDE = 'HRCSL 1996 / 011 250 5575. NPC 1960 / 071 036 1010. https://www.napvcw.gov.lk/complaint.php telligp@police.gov.lk 118';

describe('missingContacts', () => {
  it('finds numbers, links and e-mails left out of an answer', () => {
    const missing = missingContacts(GUIDE, 'Call HRCSL 1996 or 011 250 5575, and 118.');
    expect(missing).toEqual(expect.arrayContaining(['1960', '0710361010', 'https://www.napvcw.gov.lk/complaint.php', 'telligp@police.gov.lk']));
    expect(missing).not.toContain('1996');
    expect(missing).not.toContain('118');
  });

  it('is empty when every contact is present, however it is spaced', () => {
    expect(missingContacts(GUIDE, 'HRCSL: 1996, 0112505575. NPC 1960 / 0710361010. https://www.napvcw.gov.lk/complaint.php telligp@police.gov.lk 118')).toEqual([]);
  });
});
