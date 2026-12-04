# Lift Logger

iPhone-friendly screen for logging lifts straight into the **Strength log** tab of the
training-plan Google Sheet. Free: GitHub Pages hosts the app, Google Apps Script talks to the sheet.

```
iPhone home-screen app (docs/, GitHub Pages)  ──fetch──►  Apps Script web app (apps-script/)  ──►  Strength log
```

## It follows the sheet, not the other way round
Nothing about the program lives in the app. Every time it opens (or you tap **Sync**,
or come back to it after 20 s) it re-reads the sheet:
- **Sessions** = any title row in column B followed by a header row whose column B is `Exercise`.
  Dates come from the title (`WEEK 5 · TUE JAN 5 · …`), so re-dating or adding sessions just works.
- **Columns** are found by header label (`Actual lb`, `Set 1`…`Set N`, `RIR`, `Notes`, …), so
  inserting/moving columns or adding a `Set 6` column is picked up automatically.
- **Exercises, sets, target reps, Plan lb** come from the rows; changing them in the sheet changes the app.
- **Writes** are addressed by session title + exercise name (row number is only a hint), so rows
  inserted above an exercise don't cause misplaced data. If a session/exercise was renamed or
  removed while entries were waiting to sync, the app says so instead of writing somewhere wrong.

What the app writes: `Actual lb`, `Set 1..N`, `RIR`, `Notes`. It never writes formula columns
(Plan lb, Total, Result, e1RM) or `Start / override lb`.

Only two things are assumptions: the tab name (`Strength log`) and the header label `Exercise`
(both at the top of `apps-script/Code.gs`), and the year rule for dates (`START_YEAR` in Config.gs:
Sep–Dec = START_YEAR, Jan–Aug = START_YEAR + 1).

## Files
- `apps-script/Code.gs`: JSON API (`sessions`, `session`, `write`), token-protected.
- `apps-script/Config.gs`: **not in git**. `TOKEN`, `START_YEAR`.
- `docs/`: the web app (vanilla JS, no build). `config.js` holds the public API URL only.

## Updating
- App UI: edit `docs/`, commit, push. GitHub Pages redeploys. Bump `CACHE` in `docs/sw.js`.
- API: `npx @google/clasp push` from `apps-script/`, then
  `npx @google/clasp deploy -i <deploymentId>` (keeps the same URL).

## iPhone install
Open the setup link (`https://<user>.github.io/lift-logger/#token=…`) in **Safari** → Share →
**Add to Home Screen**. If the home-screen app asks for a code, paste the token.

## Security
- The Apps Script is **bound to the spreadsheet** with the `spreadsheets.currentonly` scope: it can
  only open this one file, not the rest of your Drive.
- Every API call needs the secret token (48 hex chars). Rotate it by editing `Config.gs`, then
  `clasp push` + redeploy, and re-run the phone setup link.
- Notes are always stored as plain text (a leading `= + - @` is escaped), so nothing typed in the app
  can become a spreadsheet formula. Number fields only accept numbers 0–2000. Max 200 writes per
  request, 1000 characters per note.
- The page has a Content-Security-Policy: only its own scripts, and network calls only to Google's
  Apps Script hosts.
- Keep two-factor auth on the GitHub account: whoever controls this repo controls the app code.
