# Milestr demo dashboard

This is a self-contained, static copy of the Milestr dashboard, generated from [`sample-data.json`](../sample-data.json) with the same renderer the CLI uses. It needs no backend, account, or Cloudflare credentials.

Visitors can switch between KPIs, Timeline, Tree, Kanban, and List, open item details, expand and zoom the tree, and toggle the light and dark themes. The demo does not change the sample project data.

## Open locally

Open [`index.html`](index.html) directly in a browser, or run this from the repository root:

```bash
python3 -m http.server 8000 --directory demo
```

Then visit http://localhost:8000.

GitHub displays HTML files as source code. To let visitors open the interactive demo from GitHub or npm, host the file on a static host first. The demo is not publicly hosted yet.

## Regenerate

From the repository root, after `npm ci`:

```bash
npm run demo:build
npm run demo:check
```

Regenerate the demo after changing the dashboard or the sample data. Dates are rendered in UTC so the output is reproducible across machines. The generator only reads the sample data and does not publish anything.

[`preview.png`](preview.png) shows the Kanban view. Refresh that screenshot manually if the dashboard's appearance changes.

## Host later

`index.html` is the only file needed to serve the demo. It can be uploaded to any static host, including GitHub Pages or Cloudflare Pages, after approval. Once it is hosted, update the demo link in the root README to the actual public URL.
