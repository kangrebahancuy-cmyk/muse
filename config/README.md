# config/ — local-only, never committed

What goes here (on the laptop only):

- `ovpn/` — your Surfshark manual OpenVPN config files (`.ovpn`).
  Download them from your Surfshark account and drop them ALL in —
  every server file for every country, not a small subset (the US
  alone has dozens of cities). The script rotates across cities,
  tries several servers per city when the tunnel fails, and remembers
  which cities failed for the whole run.
- `gmail-creator-token.json` — created automatically when you
  connect the creation Gmail on the webpage (OAuth consent); the
  script reads signup OTPs from that inbox.
- `gmail-otp-token.json` — legacy, old-domain mails only. Domain
  mails are @hminbox.bond now and their email-change OTPs are read
  from HM Inbox (hminbox.bond) — no token file for that.

## VPN countries

Only the countries where Muse is available (confirmed by Hanzla):
US, Canada, Japan, Singapore, Mexico, Australia, United Kingdom —
tried in that order, US first. That list is Muse-availability-driven,
not arbitrary. It lives in `VPN_COUNTRIES` in `.env`, so it can
change without editing code, and the webpage lets you pick which of
them a run uses. ("uk" also works for the United Kingdom — Surfshark
names its UK servers `uk-*`.)

Nothing in this folder is ever committed to the repo (see
`.gitignore`). The Surfshark password is never written here — it
lives in `.env` only, and OpenVPN gets it via a temp file that is
deleted the moment the tunnel goes down.
