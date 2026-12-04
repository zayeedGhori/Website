# Dead Weight Story Platform

This project now includes a provider-neutral Node.js application backed by PostgreSQL. Keep WordPress as the public website for information, booking, and marketing; host this application separately on a Node-capable service and give it a play subdomain such as `play.example.com`.

The application has three separate experiences:

- **Owner Admin** at `/owner.html`: invite customer facilitators, manage typed story drafts and published versions, assign sessions, and view global history.
- **Facilitator Portal** at `/facilitator.html`: customers can view and operate only sessions assigned to their account.
- **Team Portal** at `/play.html?join=...`: each team uses the session link and a separate access code. Team state, scoring, and live updates are session-scoped.

WordPress accounts are not used to sign into these portals. Customer facilitator accounts are invited from Owner Admin and receive a one-time temporary password that they must change on first sign-in.

## Local setup

Requirements: Node.js 20+ and a PostgreSQL database.

1. Copy `.env.example` to `.env` and set `DATABASE_URL`, `OWNER_EMAIL`, and a unique `OWNER_PASSWORD` of at least 14 characters.
2. From the project folder, install dependencies and initialize the database:

   ```powershell
   npm install
   npm run migrate
   npm run seed:story
   ```

3. Optionally import the old `data.json` results as a closed historical session:

   ```powershell
   npm run migrate:legacy
   ```

   The importer is idempotent and leaves `data.json` unchanged. The imported session has no team join link. If the old event has no recorded facilitator-end timestamp, the importer does not invent one, so it is excluded from average-duration calculations.

4. Start the server:

   ```powershell
   npm start
   ```

   Open `http://localhost:8000/owner.html`. Team sessions are created from Owner Admin after inviting a customer and selecting a published story. The existing `server.js` command is now the platform entry point; `legacy-server.js` is retained only for reference and should not be exposed publicly.

## WordPress hosting integration

Most WordPress shared hosting does not run a continuously available Node process. Do not copy these files into the WordPress PHP web root. Instead:

1. Deploy this Node application to a host that supports Node.js and connect it to a managed PostgreSQL database.
2. Point a subdomain such as `play.example.com` to that host and enable HTTPS. Set `PUBLIC_URL=https://play.example.com` and `NODE_ENV=production` in the Node host's environment.
3. Set `DATABASE_URL`, `OWNER_EMAIL`, and `OWNER_PASSWORD` in the host's secret/environment settings, then run `npm ci`, `npm run migrate`, and `npm run seed:story` as deployment/setup steps.
4. In WordPress, add a prominent button or booking follow-up link to the unique team URL created for each session. Send the separate session access code only to that booking's participants. Give the assigned facilitator the `/facilitator.html` portal URL.

Use a normal link rather than an iframe by default. It avoids third-party-cookie restrictions and keeps facilitator authentication within the play service's origin. If embedding is specifically required, set `WORDPRESS_ORIGIN` to the exact HTTPS WordPress origin and test browser cookie behavior; this setting relaxes the frame policy only for that origin. It does not create WordPress single sign-on.

HTTPS must terminate at the Node host or its trusted reverse proxy. Production cookies are marked `Secure`; do not run the production service over plain HTTP. Use a provider-managed PostgreSQL connection string with its required TLS options.
If the Node service is reachable only through a trusted reverse proxy and sign-in/access-code rate limits should use the visitor IP, set `TRUST_PROXY=true`; do not enable it when clients can connect directly to Node and spoof forwarded headers.

## GitHub Pages + Google Workspace prototype

An experimental, separate implementation is available in [`apps-script/`](apps-script/README.md). It uses GitHub Pages for a static public landing page and images, and Google Apps Script + a private Google Sheet for the owner, facilitator, and team portals. GitHub Pages cannot run the Node server or PostgreSQL.

The Pages workflow publishes `docs/`; follow [`docs/deployment.md`](docs/deployment.md) and the Apps Script setup guide to configure the `/exec` portal URL, OAuth client, Script Properties, and public team access. This prototype has not been tested against a live Google deployment or at production scale. Keep the Node/PostgreSQL app as the supported implementation until the Apps Script version passes live multi-team, identity, quota, and data-isolation tests. No production data is migrated by this prototype.

## Stories, sessions, and history

Stories use schema version 1 with fixed sections for identity/branding, roles, briefing, suspects, ordered stations, hints, answer/evidence scoring, and debrief. The owner portal provides a sectioned editor for these defined blocks and validates all content server-side; content is plain text (HTML is rejected), so player-facing content cannot inject markup. Publishing creates an immutable version, and sessions pin to that version.

Archiving a story immediately closes its active play. Authorized owner and assigned-facilitator accounts can still view session results as read-only history. Ending a session broadcasts a thank-you screen to connected teams. Sessions can also be scheduled to end automatically.

The owner can permanently delete a session and its team results, or delete a customer account and all sessions assigned to it. Otherwise records remain available. History counts each team that joins as one play, separates completed from incomplete teams, and measures duration from first team join to facilitator/session end when both timestamps exist.

## Deployment boundary

This repository contains the application and database schema, but does not provision a production Node host, PostgreSQL service, DNS record, WordPress button, or outbound invitation email. Those require access to the selected hosting and website accounts. The current platform can be deployed to any compatible Node/PostgreSQL provider using the environment variables above.
