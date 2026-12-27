/** Prints a test token: npm run token -- https://your-app.onrender.com '{"diet":"veg","allergens":["peanut"],"city":"Pune"}' */
const [base = "http://localhost:3000", profile = '{"diet":"nonveg","allergens":[],"city":"Bengaluru","budget":500}'] = process.argv.slice(2);
const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: profile });
console.log(((await r.json()) as { token: string }).token);
export {};
