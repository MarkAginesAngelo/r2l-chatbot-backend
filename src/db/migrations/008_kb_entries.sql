-- Structured Q&A documents: one document = one topic, stored as an "initial"
-- answer and an optional "detail" (follow-up) answer.
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS stage TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS entry_code TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS entry_title TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS entry_question TEXT;
-- the topic document the bot last answered from in this conversation
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS kb_entry UUID;
