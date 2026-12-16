# Privacy: hosted MCP endpoint

This page covers the public MCP endpoint at `https://mcp.cspr.trade` (`/mcp` and `/mcp/read-only`). The CSPR.trade website and app are covered by the [CSPR.trade Privacy Policy](https://cspr.trade/privacy-policy) of MAKE Technology LLC, which also applies here.

## What the endpoint collects
- **No accounts, no sign-in, no cookies.** The endpoint needs no authentication and sets no tracking cookies.
- **Request logs.** The web server records standard access logs for each request: IP address, time, path, HTTP status and user agent. MCP request bodies are not written to these logs.
- **Rate limiting.** The client IP address is counted in memory for a 60-second window to enforce the request limit. These counters are not stored.
- **Tool arguments.** Arguments you send to a tool (token symbols, amounts, public keys, transaction data you choose to submit) are used only to answer that call.

## How it is used and shared
- Tool calls are answered from public data: the CSPR.trade API and Casper Network nodes. The arguments needed to answer a call (for example a public key for a balance lookup) are sent to those services.
- Public keys and account data on Casper are public on-chain information. The endpoint never asks for, accepts or stores private keys or seed phrases.
- No data is sold, and none is shared with advertisers or used to train models.
- The read-only route `/mcp/read-only` cannot build, sign or submit transactions.

## Retention
- Web server access logs are rotated daily and deleted after 14 days.
- Rate-limit counters expire after 60 seconds.
- Nothing else from a tool call is kept after the response is sent.

## Contact
Questions or requests about this endpoint: open an issue at [github.com/make-software/cspr-trade-mcp/issues](https://github.com/make-software/cspr-trade-mcp/issues), or use the contact details in the [CSPR.trade Privacy Policy](https://cspr.trade/privacy-policy).
