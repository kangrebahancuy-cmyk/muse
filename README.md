# HM Muse Account Creator

Creates Muse accounts automatically on a Windows laptop, one per
mail in `email.txt`. Each account is created with **one plain Gmail**
(the creation Gmail) — the same Gmail for every account — then its
mail is changed to the account's own domain mail and the creation
Gmail is removed from the account, all automatically. Results land
in `data/results.json` for import elsewhere.

**What it is NOT:** it is not a bot, it does not redeem invite
codes or tokens, and it does not write to any other app's database.
Creation only.

---

## Quick start (plain user — follow in order)

You need a Windows laptop, OpenVPN-compatible `.ovpn` profile(s)
from a VPN provider, one Gmail (the creation Gmail) and a Google
Cloud project (steps 3–5 below explain each one — nothing is
assumed). OpenVPN is the client/protocol, not a VPN service; free
providers may have limited availability or require credentials.
Domain mails live on **HM Inbox** (hminbox.bond) — no second Gmail
is needed for them.

1. **Install Node.js 20+** from https://nodejs.org, and **OpenVPN
   for Windows**. Run your terminal as **Administrator** (OpenVPN
   needs it).
2. **Download this repo** (or `git clone` it) and open a terminal
   in its folder:
   ```bat
   npm install
   npx playwright install chromium
   ```
3. **Add OpenVPN profiles** — get `.ovpn` files from a VPN
   provider you trust (free or paid) and put them in
   `config\ovpn\`. OpenVPN itself does not provide free servers.
   Prefix profile filenames with their country code when possible
   (for example, `us-free-server.ovpn`); profiles without a country
   prefix appear under **Other / unclassified** in the webpage. Do
   not use profiles from an unknown source.
4. **Set up Google Cloud** (full steps in
   [Google Cloud setup](#google-cloud-setup) below): create your
   own project, enable the Gmail API, set the OAuth consent screen
   to External / Testing, add both your Gmails as test users, and
   create a Desktop-app OAuth client.
5. **Create `.env`** — copy the template and fill in your own
   values:
   ```bat
   copy .env.example .env
   ```
   Fill in `CREATOR_GMAIL`, `GOOGLE_OAUTH_CLIENT_ID` and
   `GOOGLE_OAUTH_CLIENT_SECRET`. Add `OPENVPN_USER` and
   `OPENVPN_PASS` only if your chosen provider's profile requires a
   login; otherwise leave both blank. `SURFSHARK_USER` /
   `SURFSHARK_PASS` remain supported for old setups. Every value in
   `.env.example` is a placeholder — replace it with your own. Never
   share your `.env`.
6. **Put your mails in `email.txt`** — one domain mail per line,
   in this folder, e.g. `muse1-xxxx@hminbox.bond`. Every
   @hminbox.bond address must first be **created and Shared** on
   https://hminbox.bond/mails — the script reads its
   email-change code from HM Inbox, and an unshared address
   answers nothing. (Blank lines are skipped, duplicates are
   dropped. The file is gitignored and never committed.)
7. **Run it** (as Administrator):
   ```bat
   npm start
   ```
   Open http://127.0.0.1:8787 in the browser, connect the
   creation Gmail once (see [Connecting Gmail](#connecting-gmail)), pick
   the VPN countries, and press **Start**.

That is the whole flow. The sections below explain each part in
detail.

---

## Features

- Automatic signup with one plain creation Gmail, OTP auto-read
  from Gmail (or typed by hand).
- OpenVPN support for provider-supplied `.ovpn` profiles, with
  optional credentials, country grouping and profile rotation.
- Automatic email change to the account's own domain mail via
  Meta Accounts Center.
- Automatic removal of the creation Gmail from the finished
  account.
- Local webpage to control it all: Start / Stop, live log, manual
  OTP box, results table.
- Idempotent re-runs: finished accounts are skipped, unfinished
  ones are retried from their actual state.
- 260 unit tests, browser parts mocked — no network needed to run
  them.

## What it does, per account

1. **Sign up with the creation Gmail** — VPN OFF, open muse.ai,
   wait for the page to load (the script only touches the form
   once Continue is visible AND enabled), enter the creation
   Gmail (`CREATOR_GMAIL`) and Continue. The signup OTP is
   fetched automatically from the creation Gmail's own inbox via
   the Gmail API (OAuth, connected once on the webpage) — or typed
   by hand in the webpage's OTP box when no Gmail is connected.
   Signup with a dot- or plus-trick variant of the creation Gmail
   does **not** work: every account signs up with the plain Gmail.
   A profile form can ask for first name, last name and date of
   birth — filled with a random 18+ identity (the accounts are
   handed on, no real identity is used; the step is conditional —
   if the page goes straight to the waitlist, no profile form is
   waited for). An account that already exists shows "Continue
   with your Meta Account" instead of the profile form — the
   script clicks Continue and that mail is done. The activation
   view ("What would you like to call me?") is completed too.
2. **Use the configured OpenVPN profile** — connect to a server
   in one of the selected country groups (see [OpenVPN profiles and
   rotation](#openvpn-profiles-and-rotation)) → reload → the waitlist
   disappears. A disclosure screen can appear after the reload —
   the script clicks its Continue button. If a verification screen
   is asked for, the script trims the URL (removes the
   verification part, keeps up to `access`) and reloads; if that
   fails it switches to the next server.
3. **Change the mail to the account's own domain mail** — the
   script opens Meta Accounts Center directly at the contact-info
   page, adds the next domain mail from `email.txt`, and confirms
   it with the code sent to that mail. For an @hminbox.bond mail
   the code is fetched automatically from **HM Inbox**
   (hminbox.bond — the address must be created and **Shared** on
   https://hminbox.bond/mails; no Gmail token is involved).
   Old-domain mails still use the OTP inbox (`FORWARD_GMAIL`,
   where HM Mails forwarded). Either way the code can also be
   typed by hand in the OTP box. After
   the code is entered the script clicks Next and waits for the
   page to reload itself with the domain mail as the default
   contact.
4. **Remove the creation Gmail from the account** — the script
   removes the creation Gmail from the account's contact info
   (delete → confirm), so the account ends up with only its own
   domain mail. After the removal the account is logged out; the
   script does **not** log back in — it saves the row as
   `created`, closes the browser and starts the next account.

If a mail shows a popup saying "you can't create account right
now", the script clicks OK, closes, marks that account **failed**
in the results (with the reason), and moves on to the next
account — the batch never stops on that popup.

## Requirements

| Need | Details |
| --- | --- |
| Windows laptop | OpenVPN + Playwright run here. Terminal as **Administrator** (OpenVPN needs it). |
| Node.js 20+ | Check with `node --version`. |
| OpenVPN for Windows | Installed. If `openvpn` is not on your PATH, set `OPENVPN_BIN` in `.env` (e.g. `C:\Program Files\OpenVPN\bin\openvpn.exe`). |
| VPN profiles | OpenVPN installed plus trusted provider `.ovpn` profiles in `config/ovpn/`. `OPENVPN_USER` / `OPENVPN_PASS` are needed only for profiles requiring authentication. |
| Creation Gmail | `CREATOR_GMAIL`, e.g. `your-creation@gmail.com` — every account signs up with this SAME plain Gmail, and signup OTPs are read from its inbox. |
| HM Inbox mails | Domain mails are @hminbox.bond addresses, created and **Shared** on https://hminbox.bond/mails. Email-change codes are read from HM Inbox — no OTP Gmail needed. (Legacy: old-domain mails use the OTP inbox `FORWARD_GMAIL`.) |
| Google Cloud project | Your own project with the Gmail API + a Desktop-app OAuth client (see below). |
| `email.txt` | One domain mail per line, in this folder (gitignored, never committed). |

## Google Cloud setup

The script reads signup OTPs straight from the creation Gmail, so
it needs a Google Cloud project of your own with Gmail access.
(Email-change OTPs for @hminbox.bond mails come from HM Inbox and
need no Google setup at all.)
Do this once — it takes about ten minutes.

1. **Create a project.** Go to https://console.cloud.google.com,
   create a new project (any name you like). This project is yours
   only — do not reuse another app's project.
2. **Enable the Gmail API.** In the same project, go to **APIs &
   Services > Library**, search for **Gmail API** and enable it.
3. **Set up the OAuth consent screen.** Go to **Google Auth
   Platform** (or **APIs & Services > OAuth consent screen**):
   - **User type: External.**
   - **Publishing status: Testing.** In Testing, only the test
     users you add below can sign in — that is what you want.
4. **Add test users.** On the same screen, under **Audience**,
   add your creation Gmail (`CREATOR_GMAIL`) as a test user.
   (Add the OTP-inbox Gmail `FORWARD_GMAIL` too only if you still
   use old-domain mails.) If a Gmail is missing from this list,
   its sign-in fails.
5. **Create the OAuth client.** Go to **Clients** (or **APIs &
   Services > Credentials**) → **Create Credentials > OAuth
   client ID** → application type **Desktop app**. Copy the
   **Client ID** and **Client secret** into `.env` as
   `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
6. **Redirect URI — nothing to register.** The app uses
   `http://127.0.0.1:8787/api/auth/gmail/callback` (this exact
   value is in `.env.example` as `GOOGLE_REDIRECT_URI` and is
   what the code uses). You do **not** need to add it in the
   Cloud console: Desktop-app clients accept loopback
   (`127.0.0.1`) redirect URIs without registering them. Keep
   the default unless you run the webpage on a different host or
   port.
7. **Connect each Gmail once on the webpage** (see
   [Connecting Gmail](#connecting-gmail)). The tokens are saved
   in `config/` on the laptop only, with file mode `0600`.

What the app asks Google for: read-only Gmail access
(`https://www.googleapis.com/auth/gmail.readonly`) — it only
reads OTP codes, never sends mail or changes anything. The consent
screen asks for offline access so the token can be refreshed
without signing in again.

## Connecting Gmail

On the webpage there are two connect buttons:

- **Connect Creation Gmail** — starts OAuth for the creation
  Gmail (signup OTPs land in its own inbox). Token saved as
  `config/gmail-creator-token.json`.
- **Connect OTP Inbox** — legacy, only for old-domain mails:
  starts OAuth for the OTP inbox (their email-change OTPs land
  there). Token saved as `config/gmail-otp-token.json`.
  @hminbox.bond mails need no connection — their codes come
  from HM Inbox, as long as the address is **Shared** on
  https://hminbox.bond/mails.

Each opens Google's consent screen once. Sign in with the matching
Gmail — it must be listed as a test user (step 4 above), or Google
refuses the sign-in. After the consent, Google redirects back to
the webpage and the token is saved on the laptop only.

Without a connection, the page asks you to type each OTP by hand
instead (a box appears with a countdown) — that works too.

## How the webpage works

Open http://127.0.0.1:8787 after `npm start`. The page binds to
127.0.0.1 only and has no login — only this laptop can reach it.

- **Gmail connects** — the two buttons above. Each opens Google's
  consent screen once; the tokens are saved in `config/` on this
  laptop only.
- **Mails** — the page shows the `email.txt` status: how many
  mails, how many already created, how many to go.
- **Creation Gmail / OTP inbox** — the page shows the creation
  Gmail every account signs up with and whether each Gmail is
  connected.
- **New batch** — the VPN profile groups to use (country checkboxes,
  US first; unclassified profiles appear under Other, and empty groups
  are disabled), the gap after each account in seconds (Min / Max, 0 = no gap), and a
  **Show browser window** checkbox to watch the browser work in a
  visible window instead of headless.
- **Start / Stop** — Start runs the whole `email.txt` list in the
  background (already-created mails are skipped). Stop ends the
  run after the current step: the browser closes and the VPN
  drops.
- **Show browser window (headed mode)** — tick the checkbox on the
  New-batch form (or set `CREATOR_HEADED=1` in `.env`) to watch
  the browser work in a visible window. It runs in slow motion
  (150ms between actions) so the clicks and typing are followable
  live. If an account fails, its window stays open so you can see
  exactly what happened — close the window and the next account
  starts (or it continues on its own after 5 minutes). Headless
  stays the default when both are off.
- **OTP box** — when a code is needed and Gmail auto-fetch is not
  set up, an "OTP Needed" box appears with a 6-digit field, a Send
  Code button and a countdown (120s for auto-fetch, 5 min for a
  hand-typed code).
- **Live log** — every step, with attempts + seconds left while
  waiting for an OTP. Nothing ever spins forever: OTP waits cap
  at 120s, manual OTPs at 5 min.
- **Results** — the table at the bottom mirrors
  `data/results.json`.

## `email.txt` — the mail list

One domain mail per line, in this folder — now @hminbox.bond
addresses from HM Inbox, e.g.:

```
muse1-xxxx@hminbox.bond
muse2-xxxx@hminbox.bond
```

Each address must be created **and Shared** on
https://hminbox.bond/mails before the run, or its email-change
code cannot be read. Blank lines are skipped,
duplicates are dropped, and a bad line stops the run before any
browser opens (the file is read at Start and the error is shown on
the page). The file is **gitignored** — it lives on the laptop
only and is never committed. If it is missing or empty, Start
fails with a clear message and nothing opens.

## Results file (`data/results.json`)

One row per mail:

```json
{
  "gmail": "account1@example.com",
  "signupGmail": "your-creation@gmail.com",
  "createdAt": "2026-12-01T06:00:00.000Z",
  "accessedAt": "2026-12-01T06:02:00.000Z",
  "status": "created",
  "vpnLocation": "us-nyc",
  "finishedAt": "2026-12-01T06:03:00.000Z"
}
```

| Status | Meaning |
| --- | --- |
| `created` | Done — mail changed, creation Gmail removed. Skipped on re-runs. |
| `created_needs_email_change` | Account exists but the mail change did not finish. Retried on re-run. |
| `created_needs_removal` | Mail changed but the creation Gmail is still on the account. Retried on re-run. |
| `failed` | Could not be created (e.g. "can't create" popup, robot check). Retried on re-run. |
| `stopped` | The run was stopped mid-account. |

`createdAt` is the moment the signup OTP is accepted — the 48h
claim timer runs from there. Re-runs are idempotent: only `created`
rows are skipped; `created_needs_*` rows are retried, and the
script probes the account's actual contact state first (one mail
→ add the domain mail; two mails → remove the old one) instead of
blindly re-adding.

## OpenVPN profiles and rotation

Put trusted provider `.ovpn` profiles in `config/ovpn/` (or set
`OVPN_DIR`). OpenVPN is the client/protocol, not a provider or a
source of free servers. Free VPN profiles may be unreliable, have
usage limits, or require credentials; check the provider's terms and
avoid profiles from unknown sources. The project does not download
or refresh free-server lists automatically.

- Existing Surfshark filenames continue to group UDP/TCP profiles
  by city, prefer UDP, and try up to three files per city.
- Other providers' `.ovpn` files are supported one profile per
  location. A filename beginning with a two-letter country code
  (for example, `de-berlin.ovpn` or `JP_server_12.ovpn`) is grouped
  under that country. Profiles whose country cannot be inferred are
  listed as **Other / unclassified**; select that checkbox to use
  them. You can rename a profile with a country prefix if needed.
- The seven existing default country groups remain first in the
  picker. Other country codes found in filenames are added
  automatically. `VPN_COUNTRIES` sets the preferred order; `uk` is
  also accepted as an alias for `gb`. Add `other` to include
  unclassified profiles in a configured default selection.
- Locations that fail are remembered for the whole run. A working
  location is tried first for the next account, and the tunnel stays
  up until the run ends or is stopped.

## Safety — secrets never leave the laptop

- **No credentials anywhere in the repo.** `.env`, `email.txt`,
  `config/` (except its README), `data/`, `*.ovpn` and `*.log`
  are gitignored. Optional OpenVPN credentials are written to a
  temp file for OpenVPN only and deleted when the tunnel goes down.
  OTPs and passwords are never logged or printed.
- **One Gmail + one mail, one account** — each account signs up
  with the creation Gmail and targets one domain mail; a re-run
  skips mails already marked `created`.
- **Gaps between creations** — a random gap after each account,
  set on the webpage ("Gap — Min / Max", seconds, 0 = no gap, the
  default). The `.env` values `CREATE_GAP_MIN_MS` /
  `CREATE_GAP_MAX_MS` (2–5 min) are only the fallback when the
  form sends no gap.
- **Always the latest OTP** — Gmail and HM Inbox fetches only
  accept codes newer than the moment the code was requested, so
  a stale code from an earlier attempt is never used. HM Inbox
  reads are public only for **Shared** addresses (enforced by
  its Firestore rules) — unshare an address and its codes stop
  answering.
- **Localhost only** — the webpage binds to 127.0.0.1. There is no
  login because only this laptop can reach it.

## Known limits (read before the first live run)

- The flow has been run live many times on a laptop and works end
  to end (signup → waitlist bypass → email change → removal), but
  Meta changes its pages without warning — if a step stops
  matching, the run logs exactly what the page looked like (URL,
  inputs, buttons — never values), so the flow can be fixed from
  the log.
- OpenVPN needs Administrator rights on Windows; without them the
  VPN step fails and the waitlist cannot be bypassed.
- Meta has banned farmed Muse accounts in bulk before. A robot
  check ("you can't create a new account right now", or a redirect
  back to the login page) can appear mid-batch — the script marks
  that account `failed` and moves on, but a burned creation Gmail
  or IP cluster does not recover by retrying. In practice, one
  creation Gmail on one IP lasted roughly 19 accounts before the
  robot check appeared; a fresh Gmail lasted fewer. Treat that as
  observed behaviour, not a promise — your mileage will differ.
- The script creates accounts one at a time, in sequence. Parallel
  creation is not supported: multiple OpenVPN tunnels do not run
  cleanly on one laptop, and simultaneous signups are riskier.

## Troubleshooting

Each problem below is one the script logs clearly — check the live
log on the webpage first; it says which step failed and what the
page looked like.

- **OpenVPN fails to start.** Run the terminal as Administrator
  and try again. OpenVPN cannot start a tunnel without it. If
  `openvpn` is not on your PATH, set `OPENVPN_BIN` in `.env`
  (for example `C:\Program Files\OpenVPN\bin\openvpn.exe`).
- **The VPN tunnel never comes up.** Check that the profile is
  current and that its provider credentials are set if required.
  Surfshark city groups try up to 3 server files (30 seconds each);
  generic profiles are tried one file per location. Free endpoints
  may be offline or rate-limited, so check the provider and try a
  different profile.
- **The signup OTP never arrives.** The script polls Gmail for up
  to 120 seconds. Check that the creation Gmail is connected on
  the webpage (see [Connecting Gmail](#connecting-gmail)) and that
  the code is in its inbox — the fetch only accepts codes newer
  than the moment the code was requested, so an old code is never
  used. If Gmail is not connected, type the code in the manual OTP
  box on the webpage (it waits up to 5 minutes).
- **"You can't create a new account right now".** This popup is
  normal when Meta rate-limits creation. The script clicks OK,
  marks that account `failed` in the results, and moves on to the
  next account — the batch never stops on it.
- **Robot check / redirected back to the login page.** The script
  marks the account `failed` and moves on. Stop the run: a burned
  creation Gmail or IP cluster does not recover by retrying —
  hammering retries makes it worse. Rest the Gmail, and use a
  different creation Gmail next time.
- **The waitlist will not clear after the VPN connects.** The
  script tries the countries in the order set in `VPN_COUNTRIES`,
  one city at a time, and reloads after each switch. Let it work
  through the list; if every country fails, stop the run and try
  again later.
- **The email-change code does not arrive.** For an
  @hminbox.bond mail, check the address is created **and Shared**
  on https://hminbox.bond/mails — an unshared address's mail is
  never readable, and the log says so (HTTP 403 hint). Also check
  https://hminbox.bond/otp shows the code for that address. For
  an old-domain mail, check forwarding to the OTP inbox
  (`FORWARD_GMAIL`) and that it is connected on the webpage.
  The script polls for up to 120 seconds before giving up on that
  account (it is saved as `created_needs_email_change` and retried
  on the next run).

## For developers

### Architecture

The run is a small pipeline: the webpage (`server.js`) owns the
batch, the runner owns the mail list, the engine owns the browser.

```
email.txt ──> runner (batch, gaps, skip logic)
                 └─> creator (Playwright: signup → waitlist → mail change → removal)
                        ├─> vpn (OpenVPN: connect, rotate profiles/cities)
                        ├─> gmail / otp (Gmail API: signup OTP codes)
                        ├─> hminbox (HM Inbox Firestore: domain-mail OTP codes)
                        └─> results (data/results.json)
```

### Where the code lives

| File | What it does |
| --- | --- |
| `server.js` | Local webpage (127.0.0.1:8787): Start/Stop, live log, OTP box, Gmail OAuth routes (`/api/auth/gmail`, `/api/auth/gmail/callback`). |
| `env.js` | Minimal zero-dependency `.env` loader (real environment variables always win). |
| `lib/creator.js` | The Playwright engine: signup form, waitlist bypass, disclosure/verification handling, email change, Gmail removal, "can't create" popup. |
| `lib/runner.js` | The batch runner: reads `email.txt`, skips `created` rows, applies the inter-account gap, drives the engine per mail. |
| `lib/vpn.js` | Provider-neutral OpenVPN profiles: optional credentials, country grouping, Surfshark city grouping, retries, and `--disable-dco`. |
| `lib/gmail.js` | Gmail API: OAuth consent URL, code exchange, token storage (`config/gmail-<which>-token.json`, mode `0600`), read-only scope. |
| `lib/otp.js` | OTP selection: newest code only, Muse-only filter, poll wait. |
| `lib/hminbox.js` | HM Inbox OTP fetch: Firestore REST query for @hminbox.bond domain mails (Shared addresses only). |
| `lib/results.js` | `data/results.json`: one row per mail, atomic writes, merge by mail. |
| `lib/emaillist.js` | `email.txt` reader: blank lines skipped, duplicates dropped, bad lines fail fast. |
| `lib/url.js` | Page classifier: activation view, waitlist, disclosure, verification-URL trimming. |
| `lib/gmailvariants.js` | Legacy, unused (see below). |
| `public/index.html` | The webpage UI (single page, no build step). |
| `test/` | Unit tests, one file per module. Browser parts are mocked. |

### Environment variables

Every variable the code reads is documented in
[`.env.example`](.env.example) — 24 in total, including three
optional path overrides (`CREATOR_EMAIL_LIST_FILE`,
`CREATOR_GMAIL_VARIANTS_FILE`, `CREATOR_RESULTS_FILE`, used
mainly by the tests). If you add a variable the code reads, add
it there too, with a placeholder value — never a real one.

### Tests

```bat
npm test
```

260 unit tests for the pure logic (URL trimming, location
rotation, OTP parsing/selection, `createdAt` handling, output
JSON shape, the `email.txt` list reader, the Settings /
Accounts Center steps, the "can't create" popup path, and the
batch runner's skip-on-rerun). The browser parts are mocked out —
no Chromium or network needed. All 260 must pass before a PR is
opened (1 is skipped by design when no real `.ovpn` files are
present; see [CONTRIBUTING.md](CONTRIBUTING.md)).

### Legacy files (unused — do not build on them)

- `gmail-variants.txt` + `lib/gmailvariants.js` — dot/plus variants
  of the creation Gmail. Signup with a variant does not work, so
  the run never reads these files. They stay in the repo,
  untouched, in case they are ever needed again.
- `EMAIL-CHANGE-STEPS.md` — the working notes the email-change
  and removal steps were built from (dictated steps + live-run
  observations). Useful background for contributors; not a user
  guide.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) — fork, branch, small
focused PRs, tests green first, and never commit a secret.
