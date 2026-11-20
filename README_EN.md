<p align="center">
  <img src="docs/images/xhs-data-helper-banner.png" alt="XHS Data Helper: a local-first collector and exporter for public Xiaohongshu content" width="1200">
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Extension-29271d?logo=googlechrome&logoColor=white" alt="Chrome Extension">
  <img src="https://img.shields.io/badge/Manifest-V3-b7791f" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Version-1.0.1-29271d" alt="Version 1.0.1">
  <img src="https://img.shields.io/badge/Local--first-No%20remote%20upload-b7791f" alt="Local-first, no remote upload">
  <img src="https://img.shields.io/badge/JavaScript-Vanilla-29271d?logo=javascript&logoColor=white" alt="Vanilla JavaScript">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-b7791f" alt="MIT License"></a>
</p>

XHS Data Helper is a local-first Chrome Manifest V3 extension. It collects public content that you explicitly select on Xiaohongshu pages and exports the results to local files.

The extension does not provide a separate sign-in. It uses the Xiaohongshu account already signed in to your current browser. It does not provide cloud sync or upload collected data to a third-party service. Data stays in the current browser session until you choose to export it.

> [!IMPORTANT]
> This is an independent open-source project. It is not affiliated with, endorsed by, or authorized by Xiaohongshu or its related companies. Only collect and use content that you are legally allowed to access and save.

## Features

| Capability | Description |
| --- | --- |
| Note collection | Collect public notes from discovery, search, and creator pages, including the current search tab and filters |
| Details and comments | Collect note text, media links, and top-level comments |
| Creator profiles | Collect public creator information and note lists |
| Search users | Collect public summaries from user search result cards |
| Search suggestions | Save public suggestions returned by the search box |
| Explicit collection | Start tasks from inline buttons, the floating control, or the Chrome side panel |
| Session staging area | Select, delete, clear, and restore items during the current session |
| Local export | Export ZIP, JSON, Markdown, or TXT files |
| Media download | Package accessible images and videos from one note into a ZIP file |

## Design principles

- **Local-first**: collected data is stored in `chrome.storage.session`; the extension has no remote data service.
- **User initiated**: only a valid collection session can write items to the staging area.
- **Limited permissions**: permissions and host access are restricted to collection, side-panel, and download workflows.
- **No access-control bypass**: the project does not bypass sign-in, CAPTCHAs, access controls, rate limits, or platform safeguards.
- **Traceable source data**: batch exports keep structured fields instead of silently dropping them.

## Supported pages

- Xiaohongshu discovery pages
- Search result pages
- Note detail pages
- Creator profile pages

Xiaohongshu may change its pages and APIs at any time. If a collection entry point stops working, search the existing [Issues](https://github.com/kakarrot-dev/xhs-local-exporter/issues) before opening a new report.

## Screenshots

### Creator page detection

The extension identifies the current creator and page type, then shows the available collection scope in the side panel.

![XHS Data Helper empty staging area on a creator page](docs/screenshots/profile-page-empty-state.png)

### Collection and staging

Collected notes and creator details are grouped by type in the session staging area, where you can select, remove, or export them.

![XHS Data Helper with collected notes and creator details](docs/screenshots/profile-page-collected-data.png)

### Search result collection

On a search result page, choose All, Images, or Videos and apply any filters, then collect the notes currently loaded on the page. On the Users tab, collect the loaded user-card summaries instead. Depending on what the card displays, these summaries contain a nickname, Xiaohongshu ID, follower count, and note count; they are not complete creator profiles. The creator-note collection limit also applies to user-card summaries.

![XHS Data Helper collecting notes from search results](docs/screenshots/search-page-collected-data.png)

## Installation

The repository uses plain JavaScript, HTML, and CSS. There is no build step, so Chrome can load the source directory directly.

1. Clone the repository:

   ```bash
   git clone https://github.com/kakarrot-dev/xhs-local-exporter.git
   ```

2. Open `chrome://extensions/` in Chrome.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the cloned `xhs-local-exporter` directory.

After updating the code, reload the extension from `chrome://extensions/` and refresh any open Xiaohongshu tabs. Existing content scripts are not replaced automatically.

## Usage

1. Sign in and open `https://www.xiaohongshu.com/`.
2. Navigate to a supported page.
3. Select the content you want from an inline button, the floating control, or the side panel.
4. Follow progress in the side panel and use “停止采集” to stop a task if needed. Review staged items when it finishes. Creator collection counts distinct notes saved and reports the actual total if the profile provides fewer than requested.
5. Select the items to keep and export them in the required format.

> [!WARNING]
> The extension uses the Xiaohongshu account signed in to your current browser. Continuous scrolling, frequent actions, or large collection jobs in a short period may trigger platform safeguards. This can restrict access, require verification, or, in severe cases, lead to an account ban. Use smaller collection limits, work in batches, and leave time between jobs. Stop immediately if Xiaohongshu shows a CAPTCHA, access error, or risk-control warning. Do not keep retrying.

The staging area uses `chrome.storage.session`. The browser may clear this data when the session ends, so export important items promptly.

## Export formats

| Format | Contents | Best for |
| --- | --- | --- |
| ZIP | `data.json`, note Markdown, creator Markdown, suggestion TXT, and a readme file | Complete archives |
| JSON | Full structured data | Programs and data analysis |
| Markdown | A combined readable document | Reading, organization, and note-taking tools |
| TXT | Compact plain text | Quick review and copy-paste workflows |

Batch exports store images and videos as their original URLs. A single-note media export attempts to fetch accessible files and package them into a ZIP. Results still depend on URL lifetime, network conditions, and Xiaohongshu access policies.

## Data flow and privacy

```text
Xiaohongshu page responses
  -> observe and parse page APIs
  -> store raw data by browser tab
  -> user starts a collection task
  -> browser-session staging area
  -> user selects an export format
  -> Chrome downloads local files

Search user cards -> user collects visible summaries -> browser-session staging area
```

- The extension has no separate sign-in, account sync, token sync, or remote push feature.
- It does not include telemetry, analytics, advertising, or background uploads.
- Cookies, tokens, request headers, and other authentication data are not written to logs or exports.
- Collected results are stored in `chrome.storage.session`.
- Collection limits and the floating-control position are stored in `chrome.storage.local`.
- Files are saved locally through the Chrome Downloads API.

## Permissions

| Permission | Purpose |
| --- | --- |
| `activeTab` | Identify and interact with the active Xiaohongshu tab |
| `storage` | Store session data, collection settings, and UI state |
| `downloads` | Export data and download accessible images or videos |
| `sidePanel` | Provide the data-management and export interface |
| `tabs` | Detect page types, switch tabs, and message content scripts |

The extension limits `host_permissions` to:

- `https://www.xiaohongshu.com/*`
- `https://edith.xiaohongshu.com/*`
- `https://*.xhscdn.com/*`
- `https://ci.xiaohongshu.com/*`

## Repository structure

```text
.
├── background/
│   ├── service-worker.js    # Message routing, collection sessions, download proxy
│   ├── data-manager.js      # Raw collection data isolated by tab
│   └── mid-station.js       # User-selected session data
├── content/
│   ├── processors/          # API-specific parsing strategies
│   ├── interceptor.js       # Page-context API response observer
│   ├── extractor.js         # Data parsing and forwarding
│   ├── active-collector.js  # Active collection and scrolling lifecycle
│   ├── inline-buttons.js    # In-page collection controls
│   └── floatball.js         # Floating control and quick actions
├── sidepanel/
│   ├── sidepanel.html       # Side-panel page
│   ├── sidepanel.js         # UI state and interactions
│   ├── sidepanel.css        # Claude Cream visual system
│   └── save-manager.js      # Local file generation
├── docs/
│   ├── images/              # README brand assets
│   └── screenshots/         # Feature screenshots
├── icons/                   # Chrome extension icons
├── lib/jszip.min.js         # ZIP generation dependency
└── manifest.json
```

## Local development

The project does not use a bundler. Read [AGENTS.md](AGENTS.md) before making changes. Claude Code users should also read [CLAUDE.md](CLAUDE.md).

Run at least these static checks before submitting a change:

```bash
node --check background/service-worker.js
node --check content/interceptor.js
node --check content/active-collector.js
node --check content/extractor.js
node --check content/floatball.js
node --check content/inline-buttons.js
node --check sidepanel/sidepanel.js
node --check sidepanel/save-manager.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"
node --test tests/*.test.js
```

Static syntax checks do not replace browser testing. Changes to the UI, collection flow, or exports also need verification in Chrome against the relevant page, side panel, service worker, and downloaded files.

## Contributing

An issue should include:

- The affected page type and URL structure, with personal parameters removed
- Chrome and extension versions
- Reproducible steps
- Expected and actual behavior
- Console errors with cookies, tokens, and personal data removed

Keep pull requests focused. Do not include unrelated refactoring. A new collection type must include parsing, message routing, session storage, side-panel presentation, export support, and documentation.

- [Open an issue](https://github.com/kakarrot-dev/xhs-local-exporter/issues/new)
- [View pull requests](https://github.com/kakarrot-dev/xhs-local-exporter/pulls)

## Known limitations

- Xiaohongshu API or DOM changes may break individual collection entry points.
- Automated scrolling may trigger rate limits. Use smaller collection limits and work in batches.
- Media URLs may expire, so batch exports cannot guarantee long-term access.
- The extension does not bypass sign-in, CAPTCHAs, permissions, or regional restrictions.
- Regression tests cover initial SSR extraction, creator note pagination and deduplication, and collection progress and message handling. The repository has no CI, release scripts, or Chrome Web Store package.

## Responsible use

You are responsible for confirming that you have the legal right to access, save, and process the target content. Follow the Xiaohongshu Terms of Service, applicable law, and content owners' rights. Do not use this project for bulk harassment, profiling, unauthorized data resale, bypassing platform restrictions, or other rights violations.

## License

This project is released under the [MIT License](LICENSE). You may use, copy, modify, merge, publish, distribute, sublicense, and sell copies of the software, including for commercial purposes. You must retain the original copyright and permission notices in copies or substantial portions of the software.

The software is provided "as is," without warranty of any kind. The English text in [LICENSE](LICENSE) is the governing license text.

Copyright © 2026 [kakarrot-dev](https://github.com/kakarrot-dev)
