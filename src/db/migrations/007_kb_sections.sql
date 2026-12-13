-- The knowledge base is split into 8 sections (see src/services/rag/sections.js).
-- Each document belongs to one section; the chatbot works out which section a
-- person's problem falls in and searches that section (plus section 8, contact
-- details and general human rights) first.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS section SMALLINT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS section SMALLINT;
-- How many of the person's messages since the bot last asked "is there anything else?".
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS turns_since_check INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_documents_section ON documents (section);
