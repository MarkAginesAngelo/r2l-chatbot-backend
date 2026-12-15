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

module.exports = { contactTokens, missingContacts };
