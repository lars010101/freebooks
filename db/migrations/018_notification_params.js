'use strict';
// 018 — notifications in the reader's language (#333, 2026-12-21).
// message holds the English text with {placeholders} (the language-pack key);
// message_params the values as JSON. Shown translated when listed. Older rows
// (no params) hold a finished English sentence and are shown as they are.
exports.up = async ({ run }) => {
  await run(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS message_params VARCHAR`);
};
