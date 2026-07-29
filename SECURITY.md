# Security policy

## Supported versions

Security fixes are provided for the latest release.

## Reporting a vulnerability

Please use
[GitHub private vulnerability reporting](https://github.com/TC-TCQKJJ/obsidian-inbox-ai-processor/security/advisories/new).
Do not include API keys, private note contents, or plugin configuration files in
a public issue.

## Data handling

- The plugin reads only Markdown files directly inside the configured inbox.
- Note content and the configured prompt are sent to the configured API URL.
- The API key is stored in the current Vault's plugin `data.json`.
- The API key is not written into note content.
- Files are moved or converted into experience cards only after explicit user
  confirmation.
- The plugin contains no telemetry, advertising, or user tracking.

Use a trusted API endpoint and avoid processing notes that should not leave the
local computer.
