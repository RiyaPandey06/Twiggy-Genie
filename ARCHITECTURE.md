# Architecture

```
Browser ──SSE──> Genie (agent loop) ──MCP/HTTP──┐
Claude Desktop, Cursor, Inspector ──MCP/HTTP────┼─> /mcp ──> Commerce service ──> Postgres
REST clients ───────────────────────────────────┘             (rules.ts)
```
Genie has no private path to data: it uses the same MCP tools and the user's own token.

## Why the confirmation id lives in code
A prompt is a request; a database condition is a guarantee. `place_order` runs one `UPDATE ... WHERE` that requires the id to be unused, unexpired (5 min), owned by this user, and bound to a hash of the previewed cart, address, diet and allergens. Any change, replay or made-up id matches no row.

In Genie the model is not even given `place_order`. Code calls it, only when the whole next message is a clear yes. Above ₹2,000, or above the default budget, code asks twice.

**Limit:** the MCP server cannot prove that a human said yes to an *external* agent. It can only force the preview step (and a second preview above ₹2,000).

## Ask or act
Act when a sensible default exists and say what was picked. Ask one question only when the missing detail changes what gets ordered. This judgement is the model's (prompt); everything about safety is not.

## Guardrails
| Risk | Where it is stopped |
|---|---|
| Allergen or diet | `rules.ts`, on search, menu, add, and again on preview and place |
| Missing allergen data | treated as unsafe for allergic users |
| Limits said in chat | `intent.ts` extracts them; code forces them into tool arguments and stores them on the cart |
| Budget | preview refuses over a limit the user stated; over the profile's default budget or ₹2,000 it needs a second confirmation |
| Injected restaurant text | descriptions never reach a model; names are filtered; no tool can be triggered by data without passing the same gates |

**Limits:** `intent.ts` is pattern matching, so an unusual phrasing relies on the model passing `avoid_allergens`. Profile allergens are always enforced. An MCP client can change a stated limit by passing a new `max_total`, which stands for the user saying a different amount.

## Other choices
- **ETA** = prep time + straight-line distance at 20 km/h.
- **Order status** is computed from elapsed time, so there are no timers to lose on restart.
- **PGlite** locally, any Postgres in production, same SQL.
- **One cart, one restaurant** per user.
