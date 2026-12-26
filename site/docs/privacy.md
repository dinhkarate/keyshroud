# Privacy

keyshroud is a program on your computer. It has no account and no server of its own. It sends no
telemetry, usage data or crash reports, and does not look for new versions. The author of keyshroud
receives nothing from it.

## What it keeps on your computer

Everything is in `~/.config/keyshroud` (on Windows `%USERPROFILE%\.config\keyshroud`), in files that
only your user account can read (on Windows also SYSTEM and administrators).

| File | What is in it |
|---|---|
| `vault.json` | Your secrets, encrypted with AES-256-GCM. [The key](local-vault.md) is in the macOS keychain, the Linux Secret Service or Windows DPAPI, or comes from your passphrase. |
| `env.json` | Which environment variable stands for which secret: names and references, no values. |
| `redact-index.json` | Keyed fingerprints of the values, to recognise them in output. |
| `session`, `vault.session` | An open session, until it ends or you run `keyshroud lock`. |
| `audit.jsonl` | When which names were used, by what, and in which directory. No values. `KEYSHROUD_AUDIT=0` turns it off. |

If you connect Vaultwarden, Bitwarden or a team's secret manager, the sign-in to it is kept there
too, or by Bitwarden's own `bw` program. Deleting the directory removes all of this, the secrets of
your local vault included.

## What leaves your computer

Only what you set up, and only to where you pointed it:

- **The commands you run** get the secrets they need in their environment. What a command does with
  them is up to that command.
- **Your AI agent** gets the names of your secrets and the masked output of commands. What the agent
  sends to its model provider is under that provider's terms. What masking cannot catch is listed in
  [the security model](security.md#known-limits).
- **Vaultwarden or Bitwarden**, if you use one: through Bitwarden's own `bw` program, to the server
  you signed in to.
- **A team's secret manager**, if you connect one: values are read from the address you gave
  (HashiCorp Vault, OpenBao, Infisical) or through the vendor's own program (1Password, AWS, Google
  Cloud, Azure), and never written there.

## Downloads and this website

npm, GitHub and the package managers you install keyshroud from count downloads under their own
policies. keyshroud.dev is static pages without analytics or cookies; Cloudflare, which serves them,
handles your IP address to do so ([its privacy policy](https://www.cloudflare.com/privacypolicy/)).

## Questions

[Open an issue](https://github.com/dinhkarate/keyshroud/issues), or write in private as
[SECURITY.md](https://github.com/dinhkarate/keyshroud/blob/main/SECURITY.md) describes if it should not be public.
