'use strict';
/**
 * freeBooks — putting text into a page the server builds.
 *
 * Anything from the books (names, codes, texts) or from the address goes
 * through E() into HTML and through J() into a <script> block. The server
 * puts its script nonce on every <script> in a page (index.js), so one inside
 * a name or a link would run. tests/untrusted-pages-ux.mjs opens the reports
 * and pages with such names and links.
 */

/** Text as HTML, also inside a quoted attribute. */
function E(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A value as JavaScript inside a <script>: "<" is written as an escape, so
 *  "</script>" in a text can't end the block; the value read back is the same. */
function J(v) {
  return JSON.stringify(v === undefined ? null : v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Characters no company ID has. A web address with one in the company's place
 *  is refused (reports.js), and so is creating such a company (setup.js):
 *  page scripts build links from the ID. */
const BAD_COMPANY_ID = /[<>"'`\\/\u0000-\u001f]/;

module.exports = { E, J, BAD_COMPANY_ID };
