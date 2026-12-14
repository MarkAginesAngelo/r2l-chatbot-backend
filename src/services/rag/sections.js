// The eight knowledge-base sections. Every document is filed under one of them
// in the dashboard; the chatbot works out which section a person's problem
// belongs to and searches that section first (always together with section 8).
//
// `legacyCategory` links a section to the older case categories that analytics
// and reports still use.
const SECTIONS = [
  {
    id: 1,
    key: 'police-liberty',
    en: 'Police Misconduct, Torture & Personal Liberty',
    si: 'පොලිස් විෂමාචාර, වධහිංසා සහ පුද්ගල නිදහස',
    describes: 'police assault/torture, unlawful arrest or detention, false charges, forced confessions, planted evidence, police refusing a complaint, rights when arrested, prison conditions',
    legacyCategory: 'police',
  },
  {
    id: 2,
    key: 'digital-cyber',
    en: 'Digital Rights & Cybercrime',
    si: 'ඩිජිටල් අයිතිවාසිකම් සහ සයිබර් අපරාධ',
    describes: 'online blackmail/sextortion, private photos shared, hacked accounts, fake profiles, online scams and fraud, cyberbullying, online threats, hate speech, privacy and data protection',
    legacyCategory: 'cyber',
  },
  {
    id: 3,
    key: 'economic-labour',
    en: 'Economic, Social & Labour Rights',
    si: 'ආර්ථික, සමාජීය සහ කම්කරු අයිතිවාසිකම්',
    describes: 'unpaid wages, EPF/ETF, unfair dismissal, workplace rights, microfinance and debt harassment, leasing seizures, foreign-employment fraud, social security, education/health/livelihood rights',
    legacyCategory: 'financial',
  },
  {
    id: 4,
    key: 'land-environment',
    en: 'Land, Housing & Environmental Rights',
    si: 'ඉඩම්, නිවාස සහ පාරිසරික අයිතිවාසිකම්',
    describes: 'land disputes, evictions, state land and permits, housing, deeds, local-authority disputes, pollution, environmental harm, human-elephant conflict, missing civil documents',
    legacyCategory: 'land',
  },
  {
    id: 5,
    key: 'women-child-family',
    en: 'Women’s Rights, Child Rights & Family Protection',
    si: 'කාන්තා අයිතිවාසිකම්, ළමා අයිතිවාසිකම් සහ පවුල් ආරක්ෂණය',
    describes: 'domestic violence, sexual harassment, child abuse, child custody and maintenance, family disputes, violence against women, child protection at school',
    legacyCategory: 'family',
  },
  {
    id: 6,
    key: 'emergency-protection',
    en: 'Emergency Assistance & Protection Services',
    si: 'හදිසි සහාය සහ ආරක්ෂණ සේවා',
    describes: 'someone in immediate danger, threats to life, being attacked, suicide risk, urgent protection, hotlines, shelters, emergency services',
    legacyCategory: 'danger',
  },
  {
    id: 7,
    key: 'other-rights',
    en: 'Other Fundamental & Human Rights',
    si: 'අනෙකුත් මූලික සහ මානව අයිතිවාසිකම්',
    describes: 'any other fundamental right: freedom of expression, assembly, religion, discrimination, equality, the Constitution, fundamental rights petitions, UDHR, rights of minorities, disability, refugees',
    legacyCategory: null,
  },
  {
    id: 8,
    key: 'contacts-general',
    en: 'Right to Life Contact Details & General Human Rights',
    si: 'Right to Life සම්බන්ධතා තොරතුරු සහ පොදු මානව හිමිකම්',
    describes: 'how to contact R2L, R2L services and offices, general information about human rights and about R2L itself',
    legacyCategory: null,
  },
];

// Searched together with the person's own section, whatever it is:
// 7 (other fundamental & human rights) and 8 (R2L contacts + general rights).
const ALWAYS_SEARCHED = [7, 8];

function getSection(id) {
  return SECTIONS.find((s) => s.id === Number(id)) || null;
}

function isValidSection(id) {
  return Number.isInteger(Number(id)) && Number(id) >= 1 && Number(id) <= SECTIONS.length;
}

/** Sections the 'which section is this?' classifier may choose (8 is only contacts/general info). */
const TOPIC_SECTIONS = SECTIONS.filter((s) => s.id !== 8);

module.exports = { SECTIONS, TOPIC_SECTIONS, ALWAYS_SEARCHED, getSection, isValidSection };

/** Old case-category keys -> section ids (for conversations recorded before sections existed). */
const LEGACY_CATEGORY_SECTION = { police: 1, cyber: 2, financial: 3, land: 4, family: 5, danger: 6 };
module.exports.LEGACY_CATEGORY_SECTION = LEGACY_CATEGORY_SECTION;
