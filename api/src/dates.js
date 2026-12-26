'use strict';
/**
 * Today's date (YYYY-MM-DD) where the server runs: its own clock and time zone
 * (TZ in a container). Never toISOString(), which is the date in UTC: until
 * 2026-12-27 a date typed just after midnight was refused as "in the future".
 * In the browser: FB.util.today().
 */
function today(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
module.exports = { today };
