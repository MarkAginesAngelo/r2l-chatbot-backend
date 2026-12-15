function createOpenAiMock() {
  return {
    embedText: jest.fn().mockResolvedValue(new Array(8).fill(0)),
    embedBatch: jest.fn().mockResolvedValue([new Array(8).fill(0)]),
    detectLanguage: jest.fn().mockResolvedValue('en'),
    // Tagged rather than a real translation, so tests can assert localization
    // happened (e.g. a Sinhala reply looks like "[si] <english text>")
    // without depending on a live OpenAI call.
    translateText: jest.fn(async (text, targetLang) => (targetLang === 'en' ? text : `[${targetLang}] ${text}`)),
    translateDocument: jest.fn(async (text, targetLang) => (targetLang === 'en' ? text : `[${targetLang}] ${text}`)),
    translateToEnglish: jest.fn(async (text, sourceLang) => (sourceLang === 'en' ? text : `[en] ${text}`)),
    // By default the classifier has no opinion, so existing tests keep their scenario.
    classifyCase: jest.fn().mockResolvedValue(null),
    classifySection: jest.fn().mockResolvedValue(null),
    // no approved topic is picked unless a test says so
    selectEntry: jest.fn().mockResolvedValue(null),
    presentEntry: jest.fn(async ({ guidance, mode }) => `[${mode}] ${guidance}`),
    generateAnswer: jest.fn().mockResolvedValue('MOCKED GROUNDED ANSWER'),
    generateOpenAnswer: jest.fn().mockResolvedValue('MOCKED OPEN ANSWER'),
  };
}

module.exports = { createOpenAiMock };
