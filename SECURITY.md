# Security policy

remote-assist runs commands on one person's machine at the request of another, so security reports are welcome and taken seriously.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

- Email: `security@remote-assist.dev`
- Or use GitHub's private vulnerability reporting for this repository (Security → Report a vulnerability), once it is enabled.

Include what you found, how to reproduce it, and the plugin version. You will get an acknowledgement, and a fix or a decision, as soon as we can manage; please give us a reasonable time to fix it before you disclose it.

## Scope

In scope: the plugin in `plugin/` (the tools, the session code, and the safety hook `guard.py`) and the relay in `relay/`.

[docs/security.md](docs/security.md) lists the known limits of the design (for example, that an approved command runs as the person being helped, with their access to their files). Reports that show those limits are worse than described are in scope.

## Supported versions

Only the latest release gets security fixes.
