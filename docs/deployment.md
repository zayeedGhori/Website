# Publish the GitHub Pages landing page

The landing page is static. The actual owner, facilitator, and team portals run as a separate Google Apps Script web app.

1. Push the repository to GitHub.
2. In the repository settings, open **Pages** and select **GitHub Actions** as the build and deployment source.
3. The included workflow publishes the `docs/` directory and briefly waits after uploading so GitHub's artifact metadata is available to the deploy step. Once the workflow succeeds, GitHub shows the site URL in the Pages settings.
4. Follow [the Apps Script setup guide](../apps-script/README.md) to create and deploy the portal.
5. Replace `PASTE_APPS_SCRIPT_WEB_APP_URL_HERE` in `docs/index.html` with the deployed `/exec` URL, then commit and push.

For a project site, use the complete base URL, including the repository name, when setting `GITHUB_PAGES_ASSET_BASE` in Apps Script.
