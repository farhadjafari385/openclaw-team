# Security

This repository configures agents that run commands and spend money on the accounts you connect, and its
installer changes system settings. Problems in how it handles private values, file locking or the timers matter.

## Reporting a problem

Please do not open a public issue for a vulnerability or for a private value you found in this repository or its
history. Use GitHub's private report form: **Security → Report a vulnerability** on
<https://github.com/farhadjafari385/openclaw-team/security/advisories/new>.

Never paste a real token, chat id, host name or person's name into an issue or pull request.

## How private values are kept out

Team files hold `{{private:KEY}}` placeholders; the values live in `private.toml`, which is never committed.
`bin/team leaks` checks the tree and new commits against the real values before every commit and push.

Only the latest commit on `main` is supported.
