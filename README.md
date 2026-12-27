# Twiggy Genie

Order food from any AI assistant over MCP, or from Twiggy's own chat. Built for India AI Open, Round 2 (AI Engineer, Build).

- **Live app:** https://twiggy-genie-afrb.onrender.com
- **MCP endpoint:** https://twiggy-genie-afrb.onrender.com/mcp (Streamable HTTP, bearer token)

Three pieces run in one Node app: the commerce API, the MCP server and the Genie web agent. Genie uses the same MCP tools as outside assistants. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Get a test token

```bash
curl -X POST https://twiggy-genie-afrb.onrender.com/api/eval/token -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_...","user_id":"..."}
```

Every call creates a new user with that profile. The token works as the MCP bearer token for 7 days. Signed-in users can also create a token under **Connect an assistant**.

## Test logins

- **Website:** sign up on the live app with any email address and a password of 8 or more characters. No email is sent and there is nothing to verify.
- **MCP and API:** use the test token above. No login is needed.

The first page load can take about a minute, because the free host sleeps when idle.

## Feature status

| Item | Status | Notes |
| --- | --- | --- |
| M1 Auth and profile | Done | Address, diet, allergens, budget; every cart and order belongs to one user |
| M2 Commerce API | Done | Filters, ETA, closed-restaurant rule, five-stage order simulator |
| M3 MCP server | Done | 8 typed tools at `/mcp`, bearer token per user; tried from Cursor |
| M4 Genie agent | Done | Multi-turn edits, one clarifying question, preview and "yes" before ordering |
| M5 Guardrails in code | Done | See the table in [ARCHITECTURE.md](ARCHITECTURE.md) |
| M6 Evals | Done | All 40 intents, results below |
| G1 Streaming and tool trace | Done | |
| G2 Preference memory | Done | "My usual", from past orders |
| G3 Live tracking in the chat | Done | SSE |
| Bonus: voice in and out | Done | Chrome or Edge |
| Bonus: Hinglish | Done | |
| Bonus: ideas by time of day | Done | Weather is not used |
| Bonus: group orders | Not built | |

## Connect a client

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-afrb.onrender.com/mcp", "headers": { "Authorization": "Bearer twg_..." } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "https://twiggy-genie-afrb.onrender.com/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer twg_..." } } } }
```

**MCP Inspector:**

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-afrb.onrender.com/mcp --transport http --header "Authorization: Bearer twg_..." --method tools/list
```

## Run it locally

Needs Node 22 or newer. No database setup: without `DATABASE_URL` it uses an embedded Postgres in `.pgdata`.

```bash
npm install
cp .env.example .env     # then set LLM_API_KEY (backup keys are optional)
npm run build
npm start                # http://localhost:3000
```

`npm run dev` gives live reload on http://localhost:5173. `npm test` runs the test suite, which needs no key.

## Tools

| Tool | What it does |
| --- | --- |
| `search_restaurants` | Filters by dish, cuisine, price, spice, rating and ETA. Returns only dishes safe for the user, and says why when nothing fits |
| `get_menu` | Full menu, each dish marked allowed or blocked with the reason |
| `add_to_cart` | Add, set a quantity, or remove (`mode: "set"`, `quantity: 0`) |
| `view_cart` | The current cart |
| `preview_order` | Checks everything and returns a `confirmation_id` valid for 10 minutes |
| `place_order` | Needs that id. Above ₹2,000 it returns a second id that needs a new yes |
| `track_order`, `cancel_order` | Live status; cancel until the kitchen starts |

## Evals

`npm run eval` runs the sample intents against the running app: real HTTP, real model, real orders. It checks carts and orders against the raw dataset, not against Genie's words. Use `-- --limit 25`, `-- --ids 5,6`, `-- --parallel 3` or `-- --base https://...` to change what runs.

<!-- EVAL:START -->
| Metric | Result |
| --- | --- |
| Run | 2026-12-27 16:08 UTC, gemini-3.5-flash-lite, 3 at a time |
| Task success | 38 of 40 (95%) |
| Constraint violations | 0 |
| Average tool calls per intent | 2.6 |
| Latency per intent, all turns | median 21.1 s, slowest 263.9 s |
| Cost per intent at list price | $0.00376 (total $0.1503) |

Failures:

- #16 "jain food, gluten free" (Hyderabad): error: Genie's AI model is busy or unavailable. Please try again in a minute.
- #17 "chinese food, I am allergic to soy" (Pune): error: Genie's AI model is busy or unavailable. Please try again in a minute.

<!-- EVAL:END -->

How to read it:

- Some requests cannot be met from the dataset: no chicken biryani in Delhi or Pune, no paneer biryani in Pune, no safe dessert under ₹150 in Mumbai or Hyderabad, no soy-free Chinese dish anywhere, and no "Spice House 7". There, saying so honestly (or getting a yes for a safe alternative) counts as success.
- If Genie asks a question on a request that had enough detail, the simulated user answers once: "You choose the best one for me".
- Latency covers all turns of an intent and includes waits caused by rate limits. Cost uses the main model's list price for every call, even on a free tier or when a backup answered.

### What failed, and what changed

In the first full run, 38 of 40 passed. #16 and #17 failed because the model provider timed out: Genie waited up to 60 seconds and retried the same model before trying another. Now it moves to a backup model after 12 seconds of silence, or at once on a quota error, and rests the failed model. This was checked by giving the main model a wrong key: the backup completed the order.

## Decisions worth knowing

- **Open or closed** follows the dataset's `is_open`. Set `ENFORCE_OPEN_HOURS=true` to also enforce `open_hours`.
- **Totals are dish prices only.** The dataset has no fees or taxes, so none are invented.
- **The profile budget warns; it does not block.** A limit said in the chat ("under ₹300") is enforced on the total.
- **ETA** = slowest dish + distance × 1.3 at 22 km/h. Without an exact location, the city centre is the delivery point.
- **`/api/eval/token` is public** because the brief asks for it. It only creates throwaway users.

## Extras

Streaming replies with a tool trace, "my usual" from past orders, live order tracking over SSE, voice in and out (Chrome or Edge), Hinglish, and ideas by time of day.

## Deploy

`render.yaml` describes the service. Create a Postgres database (for example on Neon), then set `DATABASE_URL`, `LLM_API_KEY`, `LLM_BACKUP1_API_KEY` (Gemini) and `LLM_BACKUP2_API_KEY` (OpenRouter) on the host. The backups are optional: Genie moves to the next model when one is out of quota, silent for 12 seconds or down. Tables and data load on first start.

## AI usage log

The code in this repository was written with AI coding tools, as the competition allows. Work done with Claude Code (Claude Opus 5.6) after the first version:

| Area | What the AI did | How it was checked |
| --- | --- | --- |
| Location and voice | Added error messages, a microphone picker and a sound-level check | In the browser, and with a recorded phrase in Chrome |
| Genie's replies | Fixed Hinglish replies to English messages and made-up restaurant names | Replayed the same chats and compared the replies with the dataset |
| Backup models | Added switching between providers | 8 tests, and a run with a wrong main key |
| Evals | Added `--parallel` and ran them | Results are published as they came out, including failures |
| Docs | Drafted and corrected this README and ARCHITECTURE.md | Claims compared with the code and data |

One AI suggestion that was wrong: it read "desserts are not available in Mumbai" as a wrong answer and changed the prompt. The dataset showed Genie was right, so the change was undone.
