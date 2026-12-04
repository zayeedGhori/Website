# Apps Script + Google Sheets edition

This is an experimental alternative to the Node.js/PostgreSQL application. GitHub Pages serves the public landing page and images; the Google Apps Script web app runs the portals and backend, and a private Google spreadsheet stores activity data. The existing Node application remains the supported, locally testable implementation until this version has passed live Google-account and multi-team testing.

## Files and prerequisites

Create a standalone Apps Script project and add the files in this directory using the same names (`Code.gs`, `Domain.gs`, `Index.html`, `Client.html`, `Styles.html`, and `appsscript.json`). In Apps Script, add HTML files without the `.html` suffix in the editor: `Index`, `Client`, and `Styles`.

You need:

- A Google account that can create Apps Script projects and Google Cloud OAuth clients.
- A GitHub repository with GitHub Pages enabled for the `docs/` folder.
- A Google OAuth 2.0 **Web application** client ID for the owner/facilitator sign-in button.

## GitHub Pages

1. Push this repository to GitHub and enable **Settings → Pages → GitHub Actions**. The workflow at `.github/workflows/pages.yml` publishes `docs/`.
2. Copy the published Pages base URL, including the repository path for a project site, for example `https://OWNER.github.io/REPOSITORY`.
3. In `docs/index.html`, replace `PASTE_APPS_SCRIPT_WEB_APP_URL_HERE` with the deployed Apps Script `/exec` URL, commit, and push.
4. The two images needed by the app are in `docs/assets/`. Set the Apps Script property `GITHUB_PAGES_ASSET_BASE` to the Pages base URL from step 2, without a trailing slash. This lets the portal load the logo and floor plan from GitHub Pages.

## Google sign-in setup

1. In Apps Script **Project Settings**, associate a Google Cloud project. In that Cloud project, configure the OAuth consent screen and create an OAuth client ID with application type **Web application**.
2. Add the Apps Script web-app origins to the OAuth client's authorized JavaScript origins: `https://script.google.com` and `https://script.googleusercontent.com`. Google may require consent-screen setup and test-user access before the client is usable.
3. In Apps Script **Project Settings → Script properties**, add:

   | Property | Value |
   | --- | --- |
   | `OWNER_EMAIL` | The Google account that owns and administers the platform |
   | `GOOGLE_CLIENT_ID` | The Web application client ID from the Cloud project |
   | `GITHUB_PAGES_ASSET_BASE` | The Pages base URL from the previous section |
   | `DEAD_WEIGHT_STORY_JSON` | The complete contents of `stories/dead-weight.json` (8,667 bytes at the time this guide was written) |

4. Save the project. Run `setupPlatform()` in the Apps Script editor and authorize the requested spreadsheet and external-request scopes. It creates the private data spreadsheet and `APP_SECRET`; keep the spreadsheet private.
5. Run `seedDeadWeightStory()` once to create the initial Dead Weight story version. The setup stops safely if a story with that slug already exists.

The seed JSON is below Apps Script's per-property size limit at its current size. If it grows past the limit, use a chunked seed/import method rather than truncating it.

## Deploy and operate

1. In **Deploy → New deployment**, select **Web app**, choose **Execute as: Me**, and allow access to **Anyone** if the activity's participants must join without Google accounts. Workspace administrators can disable public web apps; if they do, this deployment model cannot serve unauthenticated teams.
2. Deploy, copy the `/exec` URL, and set it as the landing page link in `docs/index.html`. Keep the `/dev` URL private; it is for editor testing.
3. Complete one test session with at least two separate teams and phones. Verify sign-in, session scheduling, station unlocks, submissions, feedback, ending, history access, and spreadsheet contents before using it with a paying client.
4. Invite facilitators from the owner portal. They sign in with their invited Google account. Teams need the session URL and access code, but no Google account.

Apps Script functions are called by public team pages as well as signed-in portals. Owner and facilitator operations require a verified Google identity and an allow-listed account; team operations require the unguessable session link and access code. Do not publish session links or access codes. Do not share the data spreadsheet with facilitators or participants.

## Limits and safety notes

- Apps Script and Sheets have execution, storage, and concurrent-write quotas. This implementation polls every 15 seconds and has not been validated at production scale.
- Token verification depends on Google's token-info endpoint. A live deployment test is required; this code has not been independently security-audited.
- Archived stories block team play. Authorized owner/facilitator accounts can still inspect retained session history.
- The legacy Node/PostgreSQL app and its `README.md` instructions are preserved; this Apps Script project does not migrate or replace its production data.
