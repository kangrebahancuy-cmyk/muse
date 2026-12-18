# config/ — local-only, never committed

What goes here (on the laptop only):

- `ovpn/` — trusted OpenVPN `.ovpn` profiles from a VPN provider.
  OpenVPN is the client/protocol; it does not include VPN servers or
  automatically provide free service. Profiles that need no login work
  with blank credentials. If a provider requires authentication, set
  both `OPENVPN_USER` and `OPENVPN_PASS` in `.env`. The old
  `SURFSHARK_USER` / `SURFSHARK_PASS` names remain supported as a
  fallback. `OVPN_DIR` can point to another folder.
- `gmail-creator-token.json` — created automatically when you
  connect the creation Gmail on the webpage (OAuth consent); the
  script reads signup OTPs from that inbox.
- `gmail-otp-token.json` — legacy, old-domain mails only. Domain
  mails are @hminbox.bond now and their email-change OTPs are read
  from HM Inbox (hminbox.bond) — no token file for that.

## Profile naming and country groups

Existing Surfshark profile names continue to be grouped by city, with
UDP preferred over TCP. Other provider profiles are treated as one
location per `.ovpn` file. Prefix a filename with a two-letter country
code (for example, `de-berlin.ovpn` or `JP_server_12.ovpn`) to place it
in that country's group. A profile without a recognizable prefix appears
under **Other / unclassified** in the webpage. Any two-letter country
code is accepted; the original default order (US, Canada, Japan,
Singapore, Mexico, Australia, UK) is preserved.

Use profiles only from a provider you trust. OpenVPN profiles can
contain directives that affect the local machine. Free server profiles
may be unreliable, limited, or require credentials; check provider terms.

Nothing in this folder is ever committed to the repo (see `.gitignore`).
Optional VPN credentials are stored in `.env` and passed to OpenVPN via a
temporary file that is deleted when the tunnel disconnects.
