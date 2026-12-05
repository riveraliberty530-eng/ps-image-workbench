[English](README.md) | [简体中文](README.zh-CN.md)

# PS Image Workbench

![Photoshop panel for Grok image generation, editing, and layout](docs/screenshot.png)

*Local preview of the panel, attached to a sample Photoshop document. No API key is stored in this view.*

A Photoshop panel built around the xAI Grok API. Public 1.3.0 calls `https://api.x.ai/v1`, uses `grok-4.7` for text and vision, and `grok-imagine-image-2.0` for images, then applies the result to the document you already have open.

The panel is for retouching, layout, and series work inside Photoshop 20.x–28.x: quick local actions, reference images, a design agent, layer inspection, and prompt templates. Image and text can use different providers. **Fill Grok** in the provider settings writes that base URL and those two model ids. The key field starts empty, and the panel sends nothing until you paste your own key.

## Quick start

Node.js 22 or newer, on Windows x64 for the Photoshop panel.

```powershell
npm test
npm start
node tools/preview-panel.mjs
```

`npm start` opens the earlier standalone browser client. In Photoshop, open the panel from **Window → Extensions** (or **Extensions (legacy)**). `node tools/preview-panel.mjs` serves the same panel against a simulated host, so you can click through the UI before Photoshop is attached. Writing real layers still has to be checked inside Photoshop.

## Use Grok

1. Create an API key in the [xAI console](https://console.x.ai).
2. In the panel's provider settings, choose **Fill Grok**, or enter:
   - API base: `https://api.x.ai/v1`
   - Text model: `grok-4.7`
   - Image model: `grok-imagine-image-2.0`
3. The key is encrypted with Windows DPAPI and stored in the current user's profile.

Text and vision use `/v1/chat/completions`. Images use `/v1/images/generations` or `/v1/images/edits`. The model list comes from `/v1/models`. If your account shows a different model id, use the id the catalog returns.

You can store up to 64 OpenAI-compatible providers and pick image and text independently. The same screen covers layered analysis, CSV and XLSX prompt templates, and a capability check before a model is asked to do something it does not support.

## Repository

| Path | Role |
| --- | --- |
| `server.mjs` | Standalone workbench |
| `panel-server.mjs` | Photoshop panel service. It listens on localhost, preferring port `43731` |
| `account-server.mjs` | Account service |
| `lib/`, `ui/`, `panel/` | Workbench logic, pages, and the CEP extension |
| `tests/`, `tools/` | Automated tests and the local panel preview |
| `membership/`, `platform-gateway/` | Membership service and a multi-upstream gateway. You supply the URLs and keys at deploy time |
| `packaging/` | Installer scripts |
| `skills/psd-layer-split/` | Separate script that splits a flat image into a layered PSD |

`npm start` uses port `43729` for the standalone client. Panel version comes from `panelVersion` in `package.json` and should match `panel/CSXS/manifest.xml` when you cut a release.

## Security & Privacy

Bring your own xAI key. It stays on the machine that runs the panel, encrypted with Windows DPAPI, and the default configuration ships with that field empty. Put deployment URLs and secrets in your own config, not in this repository. `tests/provider-connect.test.mjs` generates a temporary certificate for `127.0.0.1` at runtime and does not keep the key.

## License

[MIT](LICENSE).
