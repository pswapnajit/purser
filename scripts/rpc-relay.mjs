// Local-only relay so `wrangler dev` can reach the public Solana RPC, which
// refuses requests that come from a Worker. Not needed with HELIUS_API_KEY.
//   npm run relay   then set SOLANA_RPC_URL=http://127.0.0.1:8899 in .dev.vars
import http from "node:http";

const UPSTREAM = process.env.UPSTREAM_RPC ?? "https://api.mainnet-beta.solana.com";
http
  .createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    try {
      const r = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body });
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(await r.text());
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: String(e) } }));
    }
  })
  .listen(8899, "127.0.0.1", () => console.log(`Solana RPC relay on http://127.0.0.1:8899 -> ${UPSTREAM}`));
