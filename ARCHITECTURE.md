# Architecture

```
Claude / Cursor / Inspector          Genie web app (React)
        |  bearer token                    |  httpOnly cookie
        v                                  v
   POST /mcp                          POST /api/chat (SSE)
        |                                  |
        |                          genie/agent.ts  <--> LLM
        |                                  |  gate() before every tool call
        v                                  v
   mcp/http.ts                     in-memory MCP link
        +--------> mcp/server.ts <---------+       8 tools, typed in and out
                         |
                    domain/*.ts                    all rules live here
                         |
                     Postgres
```

## Where each rule is enforced

| Rule | Where | Why there |
| --- | --- | --- |
| Diet and allergens | `domain/rules.ts`, called by `assertOrderable` on add, preview **and** place | Any assistant can connect, so the server cannot rely on its prompt. The profile can also change after the cart was filled |
| Order needs a confirmation | `domain/orders.ts` `placeOrder` | The id belongs to one user, one exact cart, lasts 10 minutes and works once. A row lock stops two calls using it together |
| Ask again above ₹2,000 | `placeOrder` creates a second-stage id | The first id cannot place a large order, whatever the model does |
| The user really said yes | `genie/agent.ts` `gate` and `policy.ts` `isExplicitYes` | An id proves a preview existed, not that a person agreed. Genie also needs a yes in a later message |
| "Under ₹300", "no peanuts" | `policy.ts` `updateLimits`, added to calls by `gate` | The model cannot forget or loosen a limit the user typed |
| Injected restaurant text | `rules.ts` `safeDescription` | A blocklist always misses a phrase, so raw descriptions never leave the database. No tool can change the address either |
| One user's data | Token to user in `auth.ts`; every query filters by user | No tool accepts a user id |

**Limit of this design:** with an outside assistant, the server cannot see whether the person said yes. It guarantees a fresh preview and, for large orders, two steps. The tools are also marked destructive so clients can prompt the user.

## Ask or act

`clarifyReason` decides before the model runs. If the message has no dish, cuisine, taste, price or time, or says "make it two" with nothing to refer to, the tools are withheld for that turn, so the only possible move is one question. After one question Genie acts on its best guess, because the preview still protects the user.

## Order lifecycle

Status is worked out from the time since `placed_at`, so it is right even after the server slept or restarted. A timer saves changes and pushes them to the browser over SSE. An update only applies if the status is unchanged, so a cancel and a stage change cannot both win.

## Data model

`users`, `tokens` (SHA-256 only), `restaurants`, `dishes`, `cart_items`, `confirmations`, `orders`, `order_items` (name and price copied at order time), `order_events`, `chat_sessions`.

## Trade-offs

- **One app, not three services:** one deployment, and Genie calls tools with no network hop. The folders keep the boundaries clear.
- **Stateless MCP:** every request is authenticated alone, and any instance can answer it. The server cannot push messages to clients.
- **A hand-written agent loop:** about 60 lines, so every gate is visible and testable, and any OpenAI-compatible model works.
- **Single instance:** live tracking and rate limits use memory. More instances would need Redis or Postgres `LISTEN/NOTIFY`.
