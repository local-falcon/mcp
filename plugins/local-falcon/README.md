# Local Falcon plugin for Claude

This plugin adds two skills and a connection to the Local Falcon MCP server.

## What it does

- Connects Claude to your Local Falcon account at mcp.localfalcon.com, using OAuth sign-in.
- Adds a skill that explains how to use the Local Falcon tools: scan reports, campaigns, Falcon Guard, reviews analysis and Google Business Profile.
- Adds a skill with Local Falcon's guidance on local search and AI visibility, which also works without an account.

## What it runs and sends

The plugin contains Markdown skill files and one server address. It has no hooks, no scripts and no local server. Tool calls go to the Local Falcon MCP server, which calls the Local Falcon API with your account.

## Requirements

A Local Falcon account. Scans and business searches use account credits.

## Links

- Privacy policy: https://www.localfalcon.com/privacy-policy
- Support: https://www.localfalcon.com/support-help/
- Source: https://github.com/local-falcon/mcp

## License

MIT
