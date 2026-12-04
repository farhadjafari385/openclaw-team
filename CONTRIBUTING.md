# Contributing

Issues and focused pull requests are welcome. This repository is one team's live configuration, so changes that
make it easier for other teams to adapt (clearer errors, fewer hard-coded paths, switches for host-specific parts)
are the most useful.

```bash
git clone https://github.com/farhadjafari385/openclaw-token-guard.git ~/openclaw-token-guard
python3 -m unittest discover -s tests        # Python 3.11+, Node 20.19+; uses private.example.toml only
bin/team render                              # what each agent would get, with the example values
```

- Never commit `private.toml` or any real name, id, host or token. Use `{{private:KEY}}` and add the key with a
  made-up value to `private.example.toml`.
- `git config core.hooksPath .githooks` turns on the leak check; it needs your own `private.toml` to be useful.
- A skill added under `vendor-skills/` needs its upstream `LICENSE` and a `NOTICE.md` naming the source and commit.
