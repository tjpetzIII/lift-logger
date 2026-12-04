# Lift Logger

iPhone-friendly screen for logging lifts straight into the **Strength log** tab of the
training-plan Google Sheet. Free: GitHub Pages hosts the app, Google Apps Script talks to the sheet.

## Architecture

```mermaid
flowchart LR
  subgraph Phone["iPhone"]
    UI["Lifts home-screen app<br/>docs/ served by GitHub Pages"]
    LS[("localStorage<br/>token, write queue, cached sessions")]
    SW["Service worker<br/>caches the app shell for offline use"]
  end
  subgraph Google["Google, runs as you"]
    API["Apps Script web app<br/>apps-script/Code.gs"]
    SHEET[("Strength log tab<br/>training plan spreadsheet")]
  end
  UI <--> LS
  SW -.-> UI
  UI -- "HTTPS POST, token + action" --> API
  API -- "read and write cells<br/>spreadsheets.currentonly" --> SHEET
  API -- "JSON" --> UI
```

The app holds no training data of its own: every screen is built from what the API reads out of
the sheet, and the sheet's own formulas (Total, Result, next Plan lb) stay in charge of progression.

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

How a session block in the sheet becomes a screen in the app:

```mermaid
flowchart TD
  A["Read the Strength log<br/>display values, every request"] --> B["Find header rows<br/>column B = Exercise"]
  B --> C["Map columns by header label<br/>Set 1..N, Actual lb, RIR, Notes, Plan lb, Result"]
  A --> D["Title row = any row directly above a header row"]
  D --> E["Parse the title: WEEK n · DAY MON D · NAME<br/>Sep-Dec = START_YEAR, Jan-Aug = START_YEAR + 1"]
  D --> F["Exercise rows = rows below the header<br/>until a blank row or the next block"]
  C & E & F --> G["Sessions and exercises returned to the app"]
```

What the app writes: `Actual lb`, `Set 1..N`, `RIR`, `Notes`. It never writes formula columns
(Plan lb, Total, Result, e1RM) or `Start / override lb`.

Only two things are assumptions: the tab name (`Strength log`) and the header label `Exercise`
(both at the top of `apps-script/Code.gs`), and the year rule for dates (`START_YEAR` in Config.gs:
Sep–Dec = START_YEAR, Jan–Aug = START_YEAR + 1).

## Logging a set

```mermaid
sequenceDiagram
  actor You
  participant App as Lifts app
  participant Q as Write queue on phone
  participant API as Apps Script
  participant S as Strength log
  You->>App: Tap an empty set chip
  App->>App: Fill target reps, start rest timer
  App->>Q: Queue session, exercise, field, value
  Note over App,Q: Screen updates instantly and the queue survives closing the app
  App->>API: POST write, batched about 0.4 s later
  API->>API: Check token, writable fields, size limits
  API->>S: Locate row by session title and exercise name, then set the cell
  S->>S: Formulas recalculate Total, Result and next Plan lb
  API->>S: Re-read the touched rows
  API-->>App: applied, rejected, fresh rows
  App->>Q: Remove the sent writes
  App-->>You: Saved, plus Hit or Miss from the sheet
```

### No signal at the gym

```mermaid
stateDiagram-v2
  [*] --> Queued: you edit a field
  Queued --> Queued: same field edited again, merged
  Queued --> Sending: flush
  Sending --> Saved: API ok
  Sending --> Waiting: no signal or server error
  Waiting --> Sending: retry with backoff 2 s to 60 s, back online, or app reopened
  Sending --> Rejected: session or exercise renamed or removed in the sheet
  Rejected --> [*]: warning shown, latest plan reloaded
  Saved --> [*]
```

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

```mermaid
sequenceDiagram
  actor You
  participant Safari
  participant Home as Home-screen app
  You->>Safari: Open the setup link, token in the URL fragment
  Note over Safari: The fragment is never sent to GitHub
  Safari-->>You: Install steps and a Copy code button
  You->>Safari: Share, Add to Home Screen
  You->>Home: Open Lifts
  alt token carried over in the start URL
    Home->>Home: Save token, remove it from the URL
  else iOS gave the app separate storage
    Home-->>You: Ask for the access code
    You->>Home: Paste the code
  end
  Home->>Home: Load sessions from the sheet, open today's session
```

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
