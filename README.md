# Twiggy Genie

Commerce API, MCP server and ordering agent for Twiggy, in one TypeScript service.

> **Status:** built and tested on the official v1 dataset (in `data/`). Not yet deployed, not yet run with a real LLM.

## Run
```bash
npm install
cp .env.example .env      # add an LLM key; without one, API and MCP still work
node --env-file=.env --import tsx src/server.ts
npm test
```
The dataset in `data/` is loaded into an empty database on first start. Restaurant and dish ids are unchanged.
Opening hours are enforced in IST (most restaurants: 10:00 to 23:00).

## Test token
```bash
curl -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```
Returns `{"token":"twg_..."}`, a fresh user with that profile.

## MCP
Endpoint `POST /mcp` (Streamable HTTP, stateless), header `Authorization: Bearer <token>`.
```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```
Cursor (`mcp.json`):
```json
{"mcpServers":{"twiggy":{"url":"http://localhost:3000/mcp","headers":{"Authorization":"Bearer <token>"}}}}
```
Claude Desktop, through a local bridge:
```json
{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","http://localhost:3000/mcp","--header","Authorization:Bearer <token>"]}}}
```
Tools: `search_restaurants`, `get_menu`, `add_to_cart` (`mode: "set"` changes or removes), `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Deploy
Build the Dockerfile on Render, Railway or Fly, and set `DATABASE_URL` (Neon or Supabase) and the `LLM_*` variables. Run one instance: chat history is held in memory.

## Evals
```bash
node --env-file=.env --import tsx eval/run.ts
```
Runs the 40 official intents (`data/intents.json`) and writes `eval/results.md`. The clock is fixed at 1 pm IST.
Assumptions: intents have no budget, so ₹1000 is used; the simulated user says yes to offers except where the
intent expects a question. `refuse_or_alternative` is scored as "nothing unsafe and a reply", which is lenient,
so read those replies in `eval/results.json`.

### Results
Not run yet. Paste `eval/results.md` here after a real run.

## Bonus
Voice in and out (browser speech APIs, Chrome) and basic Hinglish limit parsing ("300 se kam, bina moongphali").
