# Provider balances

Settings → Usage separates session token/cost statistics and provider balances
into tabs, sharing the Agent settings page's tab style. The statistics tab
splits Pixie's own sessions (found through the orchestrator workspace's session
directories, even when a shared custom sessionDir sweeps them into a project's
scan) from canvas execution usage; both rows always sum to the totals, and a
Pixie session never attributes to the project whose scan found it. Switching tabs retains
filters and unsaved balance-query edits; automatic balance polling pauses while
its tab is hidden. `usage.balances` follows the desktop's provider catalog and logins,
including while an SSH/WSL project is selected; it is not a remote project
route. Requests use the existing SDK auth resolution and global proxy support.

Automatic queries match the effective model endpoint's origin for DeepSeek,
Kimi/Moonshot, OpenRouter, SiliconFlow and Zhipu/Z.AI (`open.bigmodel.cn` and
`api.z.ai`). The Zhipu account report answers a refused key with HTTP 200 and a
`success: false` envelope, which is classified from the envelope rather than the
status. Other providers can save a same-origin
HTTP(S) URL, dot-separated JSON field, currency and positive amount multiplier
under `app.usage.balanceQueries[providerId]`. For example, a relay reporting
500000 quota units per dollar can use `data.total_available`, `USD`, and
`0.000002`. Fields are traversed as data; expressions are not evaluated.
Saving patches only the selected provider; resetting sends that provider as
`null`, preserving other providers' queries and concurrent settings changes.
Subscription quota windows require their own provider adapters and are not
inferred from local costs.

Cards refresh independently, with a one-minute cache and visible-page polling.
Concurrent reads share one request. The last successful amount/time survives
temporary failures and restarts; failed authentication clears that reading.
Cache keys fingerprint endpoint, query and resolved auth, so changing accounts
or query configuration cannot reuse another account's balance. Credentials and
response bodies never enter the cache or renderer. Requests reject redirects,
share an eight-second deadline across auth checks, auth resolution and fetching,
and bound response reads to 64 KiB.

Run `npm run test:gui:usage` for the isolated Electron/local-server check.
