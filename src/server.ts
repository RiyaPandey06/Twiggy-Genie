import { openDb } from './db.js';
import { seed } from './seed/load.js';
import { Commerce } from './domain/commerce.js';
import { buildApp } from './http/app.js';
import { openAiCompatible } from './agent/llm.js';

const db = await openDb();
await seed(db);
const llm = process.env.LLM_API_KEY ? openAiCompatible() : null;
if (!llm) console.warn('LLM_API_KEY is not set: API and MCP work, chat is disabled');
const port = Number(process.env.PORT ?? 3000);
buildApp(db, new Commerce(db), llm).listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP at /mcp)`));
