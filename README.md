# headrail: self-hosted headless browser API

Website: https://tanzir71.github.io/self-hosted-headless-browser-api/

A single-user HTTP gateway on localhost. It starts one headless Chromium container per session and returns a CDP WebSocket URL that any CDP client can attach to. Not affiliated with Browserbase. Session routes follow the shape of a subset of its sessions API.

## Requirements

Docker running, Node 22 or newer. No npm dependencies.

## Run

```sh
docker pull chromedp/headless-shell:latest
npm start
npm run smoke   # in a second terminal
```

Create a session:

```sh
curl -X POST http://127.0.0.1:8787/v1/sessions -H "x-bb-api-key: local"
```

## Connect

- Playwright: `await chromium.connectOverCDP(session.connectUrl)`
- Puppeteer: `await puppeteer.connect({ browserWSEndpoint: session.connectUrl })`
- Stagehand 3.x: `new Stagehand({ env: "LOCAL", localBrowserLaunchOptions: { cdpUrl: session.connectUrl } })`
- browser-use: `Browser(cdp_url=session["connectUrl"])`
- Playwright MCP: `npx @playwright/mcp@latest --cdp-endpoint "<connectUrl>"`

## Config

| Var | Default |
|---|---|
| `HOST` | `127.0.0.1` |
| `PORT` | `8787` |
| `API_KEY` | `local` |
| `PUBLIC_WS` | `ws://127.0.0.1:<PORT>` |
| `WORKER_IMAGE` | `chromedp/headless-shell:latest` |
| `WORKER_CDP_PORT` | `9222` |
| `WORKER_MEMORY` | `2g` |
| `MAX_SESSIONS` | `4` |
| `DEFAULT_TIMEOUT` | `3600` (seconds; requests are clamped to 60–21600) |

## Limits

Headless only. Sessions do not survive a gateway restart. A session ends on timeout or release. No profiles, live view or recording yet.

## Security

Binds to loopback. Change `API_KEY` before exposing it. A CDP URL is full control of the browser. To block DNS rebinding, requests must reach the gateway by IP address, `localhost`, or the hostname set in `HOST` or `PUBLIC_WS`; others get 403 (401 on the CDP route).

## Licence

Apache-2.0. The worker image is pulled from Docker Hub at run time and is not redistributed here.
