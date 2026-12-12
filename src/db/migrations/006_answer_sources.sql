-- Show staff WHERE each chatbot answer came from.
--  * messages.answer_meta records, for every bot message, how the answer was built
--    (knowledge base / general AI / fixed system message) and which document
--    passages were given to the AI, with their match scores.
--  * Channel switches: channel_messenger_enabled / channel_whatsapp_enabled
--    (editable from the dashboard Settings page; default on).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS answer_meta JSONB;

INSERT INTO settings (key, value) VALUES ('channel_messenger_enabled', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('channel_whatsapp_enabled', 'true') ON CONFLICT (key) DO NOTHING;
