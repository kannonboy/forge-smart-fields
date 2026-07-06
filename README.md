# Smart Fields

## Overview

Smart Fields is an AI-powered [Atlassian Forge](https://developer.atlassian.com/platform/forge) app for Jira that suggests field values in real time as you fill in the issue create dialog.

As you type a summary or paste a description (for example, a stack trace), the app calls a Claude model via [Forge's managed LLM API](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llm/) to triage the issue and suggest values for standard fields (priority, affects/fix versions) and configurable single-select custom fields (such as Service, Sub-system, and Team). Suggested values are applied to the create form using the [Jira UI Modifications](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-ui-modifications/) module, each annotated with a short AI-generated reason.

The UI modification is registered against your Jira site automatically at install time via an app lifecycle (`installed`/`upgraded`) trigger.

## Features

- Real-time, LLM-powered field suggestions while creating a Jira issue.
- Suggests priority, affects/fix versions, and configurable single-select custom fields.
- Inline, human-readable reasoning for each suggested value.
- Debounced, length-gated triggering to keep suggestions responsive and avoid unnecessary LLM calls.
- Uses Forge's managed LLM — no external API keys or credentials to manage.
- Self-registers its UI modification context at install time.

## Requirements

- [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/) — install the Forge CLI and connect your Atlassian account.
- A Jira cloud site to install and test the app.
- Node.js and npm.

## Quick start

Install top-level dependencies:

```sh
npm install
```

Install and build the UI Modifications client bundle:

```sh
cd static/frontend
npm install
npm run build
cd ../..
```

Deploy the app:

```sh
forge deploy
```

Install the app on an Atlassian site:

```sh
forge install
```

Start a development tunnel to proxy invocations locally:

```sh
forge tunnel
```

### Notes

- Use `forge deploy` to persist code changes.
- Use `forge install` to install the app on a new site.
- Once the app is installed on a site, the site picks up new deployed changes automatically — you do not need to rerun `forge install`.
- If you change the manifest (scopes, permissions, modules), redeploy and then reinstall (`forge install --upgrade`).

## Configuration

The custom fields the app suggests values for are configured in two places and must be kept in sync:

- **Backend** — the `CUSTOM_FIELDS` array in [`src/index.js`](src/index.js).
- **Frontend** — the `CUSTOM_FIELD_IDS` array in [`static/frontend/src/index.js`](static/frontend/src/index.js).

To use the app on your own Jira site, update the `customfield_XXXXX` ids in both arrays to match the single-select custom fields configured on your site. The LLM model can be changed via the `LLM_MODEL` constant in `src/index.js`.

> **Note:** In this version, the set of fields the app suggests values for is **hardcoded** and must be kept in sync manually across the backend and frontend (as described above). The intent is to build a future version that **dynamically adapts to the field scheme** of the project and issue type being created — discovering available fields at runtime rather than relying on hardcoded ids — so no per-site configuration is required.

## Usage

1. Install the app on your Jira site (see [Quick start](#quick-start)). The UI modification registers automatically at install time.
2. Open the **Create issue** dialog.
3. Enter a summary and/or a description (for example, paste a stack trace).
4. After a short pause, Smart Fields analyses the input and populates the supported fields with suggested values, each annotated with a short reason.

A self-contained demo storefront that generates a realistic stack trace to trigger the app is available in [`demo/`](demo/) — see [demo/README.md](demo/README.md).

## Project structure

```
├── manifest.yml                 # Forge app manifest (modules, triggers, scopes)
├── src/
│   └── index.js                 # Backend: LLM resolver + install-time UIM registration
├── static/
│   └── frontend/               # UI Modifications client bundle (esbuild)
│       ├── src/index.js         # Frontend: applies suggestions to the create form
│       └── public/index.html
├── demo/                        # Optional standalone demo prop
└── package.json
```

## Contributing

Pull requests, issues, and comments are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a pull request, and note our [Code of Conduct](CODE_OF_CONDUCT.md).

## License

This project is licensed under the Apache 2.0 License — see the [LICENSE](LICENSE) file for details.

## Support

See [Get help](https://developer.atlassian.com/platform/forge/get-help/) for how to get help and provide feedback.
