# Language packs

freeBooks' interface can be shown in other languages. A language is one file in this folder; adding one needs no code.

| File | What it is |
|---|---|
| `en.json` | The catalog: every text in the interface, generated from the code. Don't edit it by hand. |
| `sv.json`, … | A language pack: the same keys, translated. |

## How it works

- The **key is the English text** as it appears in the interface. A pack maps it to the translation:

  ```json
  "Switch company": "Byt företag",
  "Go to {page}": "Gå till {page}",
  "{n} token|{n} tokens": "{n} token|{n} tokens"
  ```
- **Placeholders** in `{braces}` are filled in by freeBooks (a date, a name, a number). Keep every placeholder; move it wherever your language puts it.
- **Plurals**: a key with `|` has one form per plural category of your language, in the order of `Intl.PluralRules` (English and Swedish: one | other).
- **Same word, different meaning**: a key may end in ` #note`, e.g. `"Journal #voucher series"`. The note tells you which meaning is meant and is never shown; English shows just `Journal`.
- **Missing texts show in English.** A pack that is half done is still useful.
- `"_meta": { "name": "Svenska", "code": "sv" }` — the name shown in Settings → Preferences → Language.

The language is each person's own choice (Settings → Preferences → Language); by default the browser's.

**Not in language packs:** account names, VAT codes, report titles and bank-statement wording belong to the company's country — see `db/jurisdictions/`. Dates and numbers follow the person's date style.

## Adding a language

1. Copy `sv.json` to `<code>.json` (e.g. `nb.json`, `de.json`, `pt-BR.json`) and set `_meta`.
2. Translate the values (never the keys). Leave out what you're not sure of: it shows in English.
3. Check it:

   ```sh
   node scripts/i18n-check.js          # how much is done, what's missing, errors
   node scripts/i18n-check.js --all    # every missing text, with where it's used
   ```

   It fails if a translation drops or renames a `{placeholder}`, a plural has the wrong number of forms, or the file isn't valid JSON.
4. Open a pull request.

## Checking the layout

Words are longer in most languages than in English (Swedish ~10–30 %, German ~30–40 %). The test language **qps** makes every text ~40 % longer, accented and in brackets — `[Šŵîţçĥ çöṁþåñý ~~~~~]` — so you can see where a longer language would clip or overlap, and spot text that isn't translated yet (it stays plain English).

- Turn it on: set the cookie `fb_lang=qps` in the browser, or start freeBooks with `FREEBOOKS_I18N_PSEUDO=1` to have it in Settings → Preferences → Language.
- `tests/i18n-layout-ux.mjs` loads the converted pages in qps at 1280 and 800 px and fails on text that runs out of its box, overlaps an icon or a neighbour, is cut off with no way to read it, or makes the page scroll sideways. Add a page to its list when you convert it.
- Layout rules that keep it working: list headings don't wrap and reserve room for the ≡ filter (the column grows instead); no fixed widths on buttons or headings — use `min-width`; long notes wrap anywhere.

## For developers

- Browser: `fbT('Text')`, `fbT('Hello {name}', { name })`, `fbTn('{n} row|{n} rows', n)` (also `FB.t`, `FB.tn`).
- Server (page builders, messages): `const { t, tn } = require('./i18n')` — the request's language is picked up automatically.
- Write whole sentences with placeholders, never sentences glued from pieces ("approved " + date + " by " + who) — word order differs between languages.
- Keyboard hints (`hint: '…'`), the help panel, menus, dialogs titles and status messages are translated where they are shown; give them plain English.
- After adding or changing texts, run `node scripts/i18n-check.js --write` to update `en.json` (CI checks it is current).
