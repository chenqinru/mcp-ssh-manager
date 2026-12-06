# Security Policy

## Supported Versions

Use this fork's newest [GitHub release](https://github.com/chenqinru/mcp-ssh-manager/releases)
when reporting a security issue with a fork build.

## Reporting a Vulnerability

Use [GitHub private vulnerability reporting](https://github.com/chenqinru/mcp-ssh-manager/security/advisories/new).
Keep credentials, identifying server information and vulnerability details out
of public issues, discussions and pull requests. Include the affected version,
component and a description of the impact.

For a problem in the original npm or Homebrew release, see the
[upstream security policy](https://github.com/bvisible/mcp-ssh-manager/security/policy).

## Scope Notes

`mcp-ssh-manager` executes commands on remote hosts on behalf of an AI assistant.
Reports are especially valuable when a tool documented as read-only or safe
(for example `ssh_db_list`, `ssh_db_query`, or any tool permitted under the
`readonly` / `restricted` per-server security modes) can be made to execute
arbitrary commands, escalate privileges, or exfiltrate data on the configured
SSH target.
