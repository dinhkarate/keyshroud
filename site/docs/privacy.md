# Privacy

keyshroud is a program on your computer. It has no account and no server of its own. It sends no
telemetry, usage data or crash reports, and does not look for new versions. The author of keyshroud
receives nothing from it.

## What it keeps on your computer

keyshroud's own files are in `~/.config/keyshroud` (on Windows `%USERPROFILE%\.config\keyshroud`). Only
your user account can read them (on Windows also SYSTEM and administrators).

| File | What is in it |
|---|---|
| `vault.json` | Your secrets, encrypted with AES-256-GCM. [The key](local-vault.md) is in the macOS keychain, the Linux Secret Service or Windows DPAPI, or comes from your passphrase. |
| `env.json` | Which environment variable stands for which secret: names and references, no values. |
| `redact-index.json` | Keyed fingerprints of the values, to recognise them in output. |
| `session`, `vault.session` | An open session, until it ends or you run `keyshroud lock`. |
| `audit.jsonl` | When which names were used, by what, and in which directory. No values. `KEYSHROUD_AUDIT=0` turns it off. |
| `account.json`, `bw/`, `sources.json` | With Vaultwarden or Bitwarden: the e-mail address and server of the account, and the login of an agent account. With HashiCorp Vault, OpenBao or Infisical: their addresses. |

Some of it is elsewhere:

- **The system's keychain** (macOS keychain, Linux Secret Service) holds the key of the local vault and,
  if you chose to store them, the master password and API key of Vaultwarden or Bitwarden.
- **Your agents' files.** With pi or omp installed, names and references (no values) go into their
  `auth.json` too. `claude-setup` and `claude-guard` change Claude Code's `settings.json` and leave a
  copy of the old one beside it.
- **Files you ask for**: `keyshroud inject -o` writes values into a file, and `keyshroud backup` an
  encrypted copy of the local vault.
- **Other programs' logins** stay with those programs: your personal `bw`, `~/.vault-token`, and the
  tools of 1Password, AWS, Google Cloud and Azure.

Deleting `~/.config/keyshroud` deletes the secrets of your local vault for good. It does not delete what
is elsewhere: in the keychain, look for entries that begin with `keyshroud` or `vaultwarden`.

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
