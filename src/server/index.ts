import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { createApp } from "./app.ts";
import { startSimulator } from "./domain/orders.ts";

const db = await openDb();
startSimulator(db);
createApp(db).listen(config.port, () => {
  console.log(`Twiggy is running on http://localhost:${config.port}  (MCP at /mcp)`);
  console.log(`Database: ${config.databaseUrl ? "Postgres" : "embedded (local only)"}. Genie: ${config.llm.options.length ? config.llm.options.map((o) => o.model).join(" -> ") : "OFF, set LLM_API_KEY"}`);
});
