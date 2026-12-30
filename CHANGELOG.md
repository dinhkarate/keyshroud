# Changelog

All notable changes are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [0.18.0] - 2026-12-30

### Added
- **A prompt you can reach when you work on a machine from another one.** A command an agent starts
  has no terminal, and a dialog on the desktop of a machine you reach over SSH, or through Orca from
  another computer, is seen by nobody. `add`, `rotate`, `source add`, `secrets_request` and a locked
  vault now ask in the terminal session the command runs in: a popup of the tmux session (a pane
  before tmux 3.2) over SSH or without a display, and a tab in an Orca terminal. It needs no
  setting; `keyshroud dialog off` turns it off, and `keyshroud dialog terminal` tries these before
  a window on the desktop. A plain SSH session without tmux still gets the line that says to run
  the command in a terminal.

### Changed
- In an Orca terminal the prompt is an Orca tab instead of a dialog on the desktop, on every system.
  When Orca cannot open one, the dialog is used as before.
- Development dependencies: typebox 1.4.12, marked 18.4.4, pi-coding-agent and pi-tui 1.12.0.

## [0.17.1] - 2026-12-30

### Fixed
- **`NODE_DEBUG` no longer makes keyshroud print secrets.** With `NODE_DEBUG=child_process` (or `*`,
  `stream`, `net`, `https`) in its environment, Node.js printed what keyshroud's own process handled
  to stderr, unmasked: the values `run` injects, a `bw` session or master password, the token of a
  team vault. The CLI, its MCP server and the Claude Code guard now run without the variable and
  hand it to the command, whose own debug lines are masked. If you ran keyshroud with `NODE_DEBUG`
  set where an agent or a CI log could read stderr, rotate the secrets those commands used.
- `keyshroud <command> --help` (and `-h`) prints the usage and exits 0; `add --help` was refused as an
  unknown argument.
- `add`, `rotate` and the MCP `secrets_request` warn when a value is shorter than 6 characters: it is
  stored and injected, but never masked.
- `install.md`: the Node.js install without sudo works on a clean Debian or Ubuntu (it needed `xz`),
  and the command that copies the skill works for every way of installing (it needed npm, which an
  apt install does not have).
- README: a copied `vault.json` does open on another machine when it is a passphrase vault.
- The translated READMEs list Homebrew and the packages; "How it works" shows team secret managers.

## [0.17.0] - 2026-12-26

### Added
- **More ways to install**: a signed apt repository (Debian, Ubuntu), a Scoop bucket, a Windows
  installer, a Nix flake and a PKGBUILD, built from each npm release in
  [dinhkarate/keyshroud-packages](https://github.com/dinhkarate/keyshroud-packages).
- **The Windows installer needs no Node.js**: it installs `keyshroud.exe`, keyshroud and a Node.js in
  one file (`scripts/build-standalone.mjs` builds it), which Git Bash finds too. Claude Code runs its
  hooks there on Windows, and the `keyshroud.cmd` of the first installer was not found.
- [Privacy](https://keyshroud.dev/docs/privacy): what keyshroud keeps on your computer, and what
  leaves it.

### Changed
- `keyshroud` without a command prints its usage and exits 0 (it was 2).
- Windows: `link-cli` says that it is for macOS and Linux; the link it made there started nothing.
- Development dependencies and the CI actions are up to date (TypeScript 7.1.2, typebox 1.4.10).

### Fixed
- **Windows: commands that open the local vault took 12 s and more** where PowerShell has no module
  cache yet, as on a new account or machine. They take a quarter of a second now.
- **Windows: the `apiKeyHelper` that `claude-setup` writes works.** Claude Code runs it with `cmd.exe`,
  which does not know the single quotes it was written with. Run `claude-setup --force` once to
  replace the old line.
- Windows: a value that looks like a path (`/abc+def/==`) reaches the programs that a Git Bash under
  `keyshroud run` starts as it is, and is masked in their output. Git Bash rewrote it.
- Windows: `dialog terminal` works for a user name with letters outside ASCII, and the command shown in
  the dialog can be pasted into `cmd.exe`. The dialog no longer speaks of a "Mac password" there.
- An MCP `initialize` request that fails gets an error answer; the client waited for one.

## [0.16.1] - 2026-12-18

### Added
- **Homebrew**: `brew install dinhkarate/tap/keyshroud` (macOS and Linux) installs the same package
  with Homebrew's Node.js. The tap follows the npm releases within a few hours.

### Changed
- Development dependencies and the CI actions are up to date (pi 1.10, marked 18.4, `cross-spawn`
  7.1.2 and `minimatch` 11.0.9 with their security fixes). The published package has no runtime
  dependencies, so installs were not affected.

## [0.16.0] - 2026-12-18

### Added
- **`keyshroud migrate --to bw [--yes]`**: the other way from `migrate --to local`. Every local vault
  item a wired name points at is copied into Vaultwarden (the agent account after `setup`), read back,
  and its names are rewired, so a second machine on the same account gets the same secrets. An item
  that is in Vaultwarden already is kept when it holds the same value and left alone when it does not.
  The local vault keeps the originals; the previous references are saved next to it (names only).
  One copy runs at a time: a second `--yes` while one is running is refused, since both would create
  the same items.

### Fixed
- **pi extension: a locked Vaultwarden no longer starts `bw` every 5 seconds for as long as pi is open**
  (#30). Without a stored master password the extension retried at a fixed 5 s, because the backoff
  was never reached, and each retry ran `bw status` and `bw list items` (plus one `bw get item` and a
  second `bw status` when names were wired). Now a retry is one `bw status`, the wait doubles from 5 s
  up to 5 minutes, and nothing is listed or fetched while there is no session. `keyshroud unlock` in a
  terminal is still noticed within 5 s: the extension reads the session file, which starts no `bw`.
- **pi starts without waiting for `bw` when no name is wired**: the first refresh then runs in the
  background (about 0.7 s saved per start); the vault's values are masked before the first tool starts.
- Creating an item in Vaultwarden while the local vault is the default looked for the name in the
  local vault, and refused a name that was only there.

## [0.15.0] - 2026-11-21

### Added
- **`keyshroud dialog terminal`**: ask in a terminal window instead of a dialog. When an agent starts
  `add`, `rotate` or `source add`, when `secrets_request` is called, or when a command needs a locked
  vault, a terminal window opens (Terminal on macOS, a console on Windows, `$TERMINAL` or the desktop's
  terminal on Linux), shows who asked, and runs the command itself (`keyshroud add …`, `keyshroud
  unlock`). You answer its masked prompt there; the value never passes through the process the agent
  started, which waits and reports how the command ended. Closing the window is a cancel; where no
  terminal window can be opened the dialog is used. Off unless you turn it on.

## [0.14.0] - 2026-11-21

### Added
- **The dialog says who asked, and how to do without it.** The window an agent's `add`, `rotate` or a
  locked vault opens now has a line `Asked from: Claude Code, in ~/project` (the agent as it names itself
  to the commands it runs, else the program that started the command, and the folder), and ends with
  the command to run in a terminal yourself when you are not sure about the window. It carries the
  keyshroud icon on macOS and Windows in place of the yellow warning sign.
- **`keyshroud dialog off`** (or `KEYSHROUD_DIALOG=off`): no window is ever opened. A command without a
  terminal then fails with the line that says to run it in a terminal, and `secrets_request` answers
  with the command to give the user. `dialog on` brings the windows back, `dialog` says which.

## [0.13.0] - 2026-11-18

### Security
- **`keyshroud run` masks in a terminal too.** Until now it masked only when its output was not a
  terminal, on the idea that a terminal means a person. Gemini CLI (its interactive shell is on by
  default), Cline (it runs commands in a VS Code terminal) and other agents run their commands on a
  pseudo-terminal, so for them `keyshroud run` printed the values as they were, into the agent's
  context. Seen with a real agent: Antigravity CLI 1.5.11 read a (made-up) value through 0.12.3 and
  reads `<redacted:NAME>` through this version. Claude Code, Codex with its default pipes, OpenCode,
  pi/omp and the MCP tools were not affected. If you use keyshroud with an agent that runs commands
  in a terminal, update, and consider the values it handled as seen by that agent's provider.
- `--no-mask` is now the one way to get output unmasked: it hands the terminal to the command. The
  skill and the setup guide tell agents never to add it.

### Changed
- **An interactive program started through `keyshroud run` needs `--no-mask`**: `keyshroud run
  --no-mask -- claude`, `keyshroud run --no-mask -- psql`. Masked output goes through a pipe, so
  without the flag such a program finds no terminal. `--mask` is still accepted and changes nothing.
- `keyshroud add --env NAME` refuses a name that is already wired to another item before it asks for
  the value (exit 5), and says what to do instead (`rotate --item`, or `unwire` first). Before, it
  stored the new value in an item that nothing used, and then reported the conflict.
- `run` exits 126 for a command that is there and cannot be run, as a shell does (it was 127).
- `secrets_run` says when a command was stopped by its time limit (`exit: … (timed out after N ms)`);
  on Windows the answer was a bare `exit: 1`.
- The setup guide for agents installs the Claude Code plugin from the shell (`claude plugin
  marketplace add`, `claude plugin install`), uses `run --only`, checks the masking once after the
  first secret, and has a section on updating. Its rules name `env --shell` and `inject` beside `get`.
- keyshroud.dev sends `X-Content-Type-Options`, `X-Frame-Options` and `Referrer-Policy` headers.

### Fixed
- **Output that is not text came out of `keyshroud run` damaged.** The stream was decoded as UTF-8
  on its way through the redactor, so every byte that is not valid UTF-8 became three others:
  `keyshroud run -- pg_dump -Fc db > db.dump`, an archive or an image written to a pipe or a file
  was silently corrupted, even with no secret wired. The output is now masked as bytes and comes
  out byte for byte; a value is still found wherever its bytes are, also when a chunk ends inside
  one of its characters. `keyshroud redact` likewise.

## [0.12.3] - 2026-11-17

### Security
- **`run --refs F` replaces `run --env-file F`** (and `migrate --refs F`). Node.js 20.6 and later
  looks for `--env-file` among the arguments of the script it runs, reads that file into the
  process environment and applies a `NODE_OPTIONS` line in it, all before keyshroud's code starts.
  A `.env.refs` from a cloned repository with `NODE_OPTIONS=--require ./x.js` therefore ran `x.js`
  inside keyshroud, although keyshroud refuses that name in an env file: the refusal came after
  Node.js had acted on it. Node.js 18 was not affected. `--refs` is a name Node.js does not know,
  so the file reaches keyshroud unread and the refusal holds; a test runs the real CLI with such a
  file. `--env-file` is still accepted, so scripts that use it keep working, and it stays as unsafe
  as before with a file somebody else wrote: move to `--refs`. The documentation, the skill and
  `import`'s hint use the new name. The MCP tools' `env_file` argument was never affected.

### Changed
- `LICENSE` names `dinhkarate` as the copyright holder, as the README and `package.json` do.
- Cline is in the list of agents that use the skill, and in the setup guide (it reads
  `~/.agents/skills`, like Codex and OpenCode).
- keyshroud.dev has a `favicon.ico` and a page for addresses that do not exist.

### Removed
- The Homebrew install that 0.12.2 announced is no longer in the README, the site or the agent
  setup guide: `npm install -g keyshroud` is the supported way to install for now. The setup guide's
  step for Codex and OpenCode does not work with a Homebrew install yet, and that path has not been
  used with a real agent.

## [0.12.2] - 2026-11-17

### Changed
- **`run --only NAME` does not run the command when `NAME` cannot be resolved.** Until now a locked
  vault or a missing item left the variable out, printed `unresolved (names only): NAME` and ran
  the command anyway, which then failed somewhere else or ran without its credential. A name asked
  for with `--only` is one the command needs: `run` now prints `Secret unresolved: NAME (reason)`
  and exits `3` (the vault could not be unlocked) or `4`, before the command starts. The
  `secrets_run` MCP tool does the same with `only`. Without `--only` nothing changes: names that do
  not resolve are left out and named, and the command runs.
- The site's Claude Code, MCP and terminal recordings and the README's demo are new takes with
  keyshroud 0.12.1. The demo setup (`assets/demo/agent-shell.sh`) takes `DEMO_ANTHROPIC_BASE_URL`
  for a key from a gateway that speaks the Anthropic API, and its tool gate also lets the smoke
  test run by its full path.

### Added
- **Four guides** in `docs/`: move a project off `.env`, CI and Docker (a passphrase vault in a
  GitHub Actions job, a Docker build with a BuildKit secret, a container), rotate a key that
  leaked, and troubleshooting. The commands in them were run against made-up values first.
- **The docs are on the site**: <https://keyshroud.dev/docs/>, built from the same Markdown by
  `npm run site` (`scripts/build-site-docs.mjs`). Each page also has a Markdown copy at
  `/docs/<page>.md`, which `llms.txt` links to. The build stops on a link to a page or heading
  that does not exist, and the tests fail when `site/docs/` is stale.

## [0.12.1] - 2026-11-15

Documentation only; the code is the same as 0.12.0.

### Changed
- **README redesigned.** It now leads with what goes wrong without keyshroud, the quickstart, what
  you get and where secrets live; the reference detail moved to pages in `docs/` (local vault,
  Vaultwarden, team secret managers, project scope, Claude Code and the guard, other agents, CLI,
  how it works, security model, FAQ). Headings that other pages link to keep their anchors. The
  Vietnamese, Chinese and Japanese READMEs follow the new one.
- **"How it compares" re-checked on 2026-11-15** against each project's documentation. It now
  describes the four approaches in use (names in and masked output out; a wrapper that masks its
  own child; a vault MCP server that returns values; an egress proxy with placeholders) and says
  what Claude Code does itself (`permissions.deny`, `sandbox.credentials`) and what it does not.
- **keyshroud.dev redesigned**, with two new recordings: a failed command masked by the guard, and
  a secret read from a HashiCorp Vault server, a project scope refusing another project's name,
  and a backup. `llms.txt` and `install.md` link to the new pages.

## [0.12.0] - 2026-11-15

Three gaps closed: a failed command in Claude Code is masked, a project can be given only its own
secrets, and the local vault has a backup.

### Added
- **`keyshroud claude-guard`** (macOS, Linux): Claude Code starts its shell through keyshroud
  (`CLAUDE_CODE_SHELL` in its settings points at a launcher in `~/.config/keyshroud/guard/`), and
  what every Bash command prints is masked as it is written, whether the command succeeds, fails
  or is interrupted. Until now a failed command was masked only when it was run through
  `keyshroud run`, because Claude Code's `PostToolUseFailure` hook cannot rewrite output. The
  command runs in the real bash or zsh with the same arguments, exit status, output order and
  working directory; background jobs keep running and stay masked. Masking comes from the
  fingerprint index (no vault access, nothing is asked), about 0.2 s per command. If the masking
  process cannot be started the command is not run, and if it stops, the shell and what it
  started are stopped (as far as the processes can be listed; the guard says when they cannot). `--off` restores the setting, and the launchers of sessions that are
  running then only start the shell; `doctor` shows `claude guard=on|off`.
- **Project scopes**: `.keyshroud.json` (`{ "only": ["NAME", "PREFIX_*"] }`) in a directory narrows
  the wired names that `run`, `env`, `get NAME`, `secrets_run`, `secrets_list`, pi/omp's shell and
  Claude Code's session context give there and below it. `keyshroud scope [--only A,B_* | --clear]`
  shows, writes and removes it; `add` and `wire` say when a new name is outside it. `secrets_run`
  takes the scope of the directory its command runs in. Masking is not narrowed, references are
  not narrowed, and a file that is not a scope (or a link to nothing) puts nothing in scope.
- **`keyshroud backup [--out FILE]`** and **`keyshroud restore FILE [--replace] [--yes]`** (in a
  terminal): the local vault in one file under a passphrase of its own, in the vault's format, and
  back again on any machine. `backup` proves the vault's current key first (as `rekey` does) and
  never writes over a file; `restore` prints a plan of names, keeps an item that has another value
  here unless `--replace`, and wires each item's variable again when nothing is wired under it.
  Items are matched by name only and get a new id here.

### Changed
- `migrate --to local --yes` with nothing left to move makes the local vault the default for new
  items, instead of leaving a machine on `backend=bw` with every name already local.

### Security
- A scope is a default against accidents, not a boundary: the file is in the repository, a
  reference names any item, and a command run elsewhere is not under it. The guard is a setting
  and a launcher a program running as the user can change. Both are described in the security model.
- A backup holds every item under its passphrase alone (scrypt N=2^17, at least 12 characters);
  `backup` and `restore` run in a terminal only, and take no passphrase from stdin.

## [0.11.0] - 2026-11-15

keyshroud reads the secret managers teams already run. Nothing is copied: a reference names the
secret, the command gets the value, the model sees the name.

### Added
- **Sources**, read-only references into other systems, usable wherever a reference is
  (`.env.refs`, `wire --item`, `inject` templates, `get`):
  - `vault://<mount>/<path>#<field>`: HashiCorp Vault and OpenBao, KV v1 and v2, namespaces,
    a private CA. Signs in with the token of `vault login` (`~/.vault-token`), a token
    (`--token`) or AppRole (`--role-id`).
  - `infisical://<project id>/<environment>/[<folder>/]<NAME>`: Infisical, cloud or self-hosted,
    with a machine identity (Universal Auth).
  - `op://…` (1Password), `awssecrets://…` and `awsssm://…` (AWS Secrets Manager and SSM
    Parameter Store), `gcpsecrets://…` (Google Cloud Secret Manager), `azurekeyvault://…`
    (Azure Key Vault): through the vendor's own CLI and its sign-in; `#key` picks a key of a
    JSON secret.
- `keyshroud source`, `source add vault|infisical`, `source rm`: which server a source is and how
  to sign in. The credential (token, AppRole secret id, client secret) is asked for like any
  secret and kept as an item in keyshroud's vault; `sources.json` holds the address and a
  reference to that item.
- `test/live.test.ts` and CI's `sources` job run the sources against real servers: HashiCorp
  Vault 2.2.2, OpenBao 2.7.2, Infisical 0.167.10, and the `aws` CLI against the moto emulator.
  1Password, Google Cloud and Azure are tested with stand-in CLIs only.

### Security
- A source is never written to; `add`, `rotate` and `rm` refuse a source reference.
- A reference cannot name a server (`?address=` is refused): the address comes from
  `source add`, so a `.env.refs` from a cloned repository cannot send a token elsewhere. It must
  be https (http on localhost only), is checked again before every request, redirects are not
  followed, and the certificate is always checked (no option to skip it; `NODE_TLS_REJECT_UNAUTHORIZED=0`
  does not reach it).
- Source credentials, login tokens and the token in `~/.vault-token` are masked in output like
  any other value (`<redacted:VAULT_SOURCE_TOKEN>`, `<redacted:INFISICAL_SOURCE_TOKEN>`).
- A vendor CLI is started with a list of arguments (a Windows `.cmd` launcher through `cmd.exe`,
  every argument escaped) and without keyshroud's vault credentials; no part of a reference can
  become one of its options.
- What a server or a vendor CLI says when it fails is never passed on (it could repeat a token
  or a secret): an error gives the HTTP status or the kind of failure, in keyshroud's own words.
- Before release, a second reader (GPT Sol 6.1) went through the change in four rounds. What it
  found and this version fixes: Node's `NODE_TLS_REJECT_UNAUTHORIZED=0` reaching source requests,
  a rotated source credential missing from the hook index, a cache without bounds, a late refusal
  ending a newer login, a line break dropped from Google Cloud values, and three rounds on error
  text taken from a server, which ended with not passing that text on at all.

## [0.10.11] - 2026-11-13

What the second reader found left over in 0.10.10 (review round 14), both on Windows.

### Security
- The check that refuses a vault's own password, on Windows: "there is no `bw`" now needs the
  lookup's own "not found" and a fresh search of every `PATH` directory with every `PATHEXT`
  extension that finds nothing; a place that cannot be looked into is not "nothing". A `bw` batch
  file whose `cmd.exe` cannot be started stops the save (0.10.10 took that for "no `bw`"), and a
  `bw` installed while a long-lived process runs is found.

## [0.10.10] - 2026-11-13

What the second reader found left over in 0.10.9 (review round 13).

### Security
- A key in `auth.json` with variables in it is filled in from the entry's own `env` first, then
  from the environment, as pi does; 0.10.9 looked only at the environment, so a key completed
  from the entry's `env` was not masked.
- The check that refuses a vault's own password takes "there is no `bw`" only from the start of
  `bw` itself failing for want of a file, with no file of that name anywhere a command is looked
  for. A `bw` that is there but cannot start (an unreadable shim, a missing interpreter) stops the
  save. "Nobody is logged in" counts only when it is all `bw` says.

### Changed
- The 0.10.9 note on the masking inventory said "a session the process opened"; it is a session
  the process has verified (one it was given counts too). Nothing is opened or renewed for it.

## [0.10.9] - 2026-11-13

What the second reader found left over in 0.10.8 (review round 12).

### Fixed
- 0.10.8: one entry in a wiring file that is no reference after all (`bw://Item/nosuchfield`, a
  broken `%` escape) stopped `run` and `secrets_run`, and kept the pi extension from loading, so
  pi masked nothing. Such an entry is now left out by itself; the pi extension loads and masks
  what it injects even if the rest of the inventory fails.

### Security
- The check that refuses a vault's own password: only "wrong password" from `bw`, no `bw` program,
  or `bw` answering that nobody is logged in count as "not the master password". A login that
  ran out, any other failure, or `bw` data that cannot be read now stop the save (0.10.8 took
  several of these for a "no").
- `claude-setup` gives the old file's mode to the very file it wrote, through its handle: a run
  stalled after its rename can no longer widen the file a later run put in place.
- A key in `auth.json` with variables in it is filled in exactly as pi does (a `${…}` that holds
  no name is text), so the filled-in key is masked in those cases too.
- The masking inventory reads a `bw://` reference only with a session the process opened that
  has not run out, and never opens or renews one (0.10.8 could renew a session that had ended).

### Changed
- README: a masked `!command` in pi uses the shell from your own pi settings, not one that only a
  project's settings name.

## [0.10.8] - 2026-11-13

What the second reader found left over in 0.10.7 (review round 11).

### Security
- pi: a value is now masked before pi's environment holds it, and the masking of a `!command`
  follows refreshes that come while it runs. In 0.10.7 a command started during a refresh could
  get a new value in its environment with the old masking.
- `secrets_run`: output collected up to the limit could end inside a character; the broken
  character hid the start of a secret from the cut, so that start could be shown. The incomplete
  bytes are now left out.
- Masked values that were still left out: a reference in a wiring file that an env file
  overrides under the same name; a reference under a provider's name in `auth.json`; a key with a
  variable inside it (`prefix-$NAME`), now masked both as text and with the variable filled in.
  References are read from a vault that is open (bw is not unlocked for them), and another
  program's `!command` in `auth.json` is no longer run just to learn its output.
- A value is not stored when it cannot be checked against a vault's own password: `bw` failing
  for another reason than a wrong password, or a local vault file that cannot be read, now stops
  `add` and `rotate`. A `bw lock` that fails after such a check is reported. (0.10.7 said the
  shared login "is left locked"; it was locked again only if `bw lock` worked.)
- An error from `bw` is cleaned of every place a submitted value stands in it, places that
  overlap included (replacing one value could leave the tail of the next).
- `claude-setup` writes through the same kind of lock as `auth.json`: a run that was stalled past
  its lock replaces nothing, and the new text stays `0600` until it is in place (0.10.7 gave it
  the old file's mode just before).

### Fixed
- pi: a `!command` runs in the shell set in your pi settings again (0.10.7 used pi's default).

### Changed
- README: which keys in `auth.json` are not masked (a bare variable name, another program's
  `!command`); the real times after which the simpler locks are taken over; what `--stdin` does
  with a final line break; where the password check has nothing to ask.
- The 0.10.6 note about the hook index named a warning every command gives; only `get`, `inject`
  and `api-key` give it. The 0.10.7 note about a command that cannot be started: it is reported
  with the command's name and the error code.

## [0.10.7] - 2026-11-13

What the second reader found left over in 0.10.6 (review round 10).

### Security
- The stream redactor could still let one character through in the middle of a secret that
  overlaps itself, when the output had first repeated it past the 4096 characters it may hold
  back. The cut now never goes past the place where an unfinished secret may have begun; when the
  hold is full it goes through finished secrets instead, which are masked on both sides of it.
  The same rule applies where `secrets_run` truncates long output.
- A lock beside a linked `auth.json` could be removed by a keyshroud command that had stalled
  twice, leaving a pending write that an older pi's update could then be overwritten by. The
  pending text is now named through that lock (`<link>.lock/via/…`), so it cannot land once either
  lock is gone.
- pi: the output of a `!command` is masked as it arrives, so pi shows, saves and summarizes the
  masked text (0.10.6 masked only what was sent to the model with a turn). A value stays masked
  after its name gets a new one, for tools that started before a rotation.
- Masked values that were still left out: a key in `auth.json` that an env file overrides under the
  same name; a reference that one wiring file overrides in another; a key that looks like a
  variable's name when there is no such variable; an item called `__proto__`.
- `KEYSHROUD_PASSPHRASE` can no longer be wired or set by an env file (it could be put back that
  way), and on Windows inherited names are dropped whatever their case.
- The master password of a `bw` login that keyshroud has never used (the local vault was chosen)
  is refused as a secret too; the login is left locked.
- A failed `bw create` or `bw edit` cannot quote a field of the item it was given (any of four
  characters or more), and a command that cannot be started is reported by its error code alone.
- `migrate --to local` groups references exactly as they are written: an id and a name that
  differ only in case are no longer taken for one item. References that would get one name in the
  local vault are moved only if they hold one value.
- `claude-setup` writes its backup and the new settings `0600` from the first byte, and runs one
  at a time.
- `rekey` and the first `add` keep the new key when the vault cannot be read back after a failure
  (they deleted it unless the read proved the vault was the new one).
- MCP: `only: null` is refused like any other value that is not a list; after a timeout the whole
  process group is killed even when the shell itself has gone.
- CI: the check for "generated with" lines also reads a commit's subject.

### Changed
- `secrets_run` adds the values it resolves to the hook index, and `run` does so for keys written
  out in `auth.json` as well.
- README: what the locks around `bw`, the dialog and session files do not promise; which pi
  reaches `auth.json` by which lock; what `!command` masking needs; Windows needs `/bin/sh` (WSL)
  for `!command` entries.


## [0.10.6] - 2026-11-13

A review of the whole code base (own reading and an independent one, round 9).

### Security
- pi 1.5 locks its `auth.json` beside the file a link leads to; keyshroud locked beside the path as
  it was written, so with a link anywhere in that path the two no longer excluded each other.
  keyshroud now takes the lock pi 1.5 takes (`<file>.lock` of the resolved file, where every link
  to the file meets), keeps the text of a pending write inside it, and takes the lock beside the
  link as well, for pi 1.2 and older. The separate `.keyshroud.lock` and its notes are gone.
- `run` piped through the stream redactor could let the last characters of a secret through when
  the output repeated a secret that overlaps itself (`ABCDEFABCDEF…`) for more than 4096
  characters. The stream now remembers what it let go for the length of a secret and masks one
  that began there to its end.
- Two different values that would get one label (an item named like a wired variable, say) are
  both masked now (`<redacted:NAME>`, `<redacted:NAME (2)>`); the second used to stay in the clear.
  A key written into `auth.json` as plain text is masked like a vault value, by `run`,
  `secrets_run`, pi and the hook index.
- Commands started by `run` and `secrets_run`: `BW_SESSION`, `BW_PASSWORD`, `BW_CLIENTID`,
  `BW_CLIENTSECRET` and `BITWARDENCLI_APPDATA_DIR` can no longer be wired or set by an env file
  (wiring could put back what keyshroud strips); with `--only`, the other wired names are removed
  from what the command inherits; `KEYSHROUD_PASSPHRASE` (the CI recipe) is not passed on and its
  value is masked.
- pi: the details and structured data of a tool result are masked like its text, and the output of
  a `!command` is masked in what is sent to the model. A value from Vaultwarden that keyshroud put
  into pi's environment is read again after a rotation.
- The Vaultwarden master password and the local vault's passphrase are refused as a secret in
  either vault (each was only refused in its own), also when the passphrase vault is closed.
  `migrate` skips an item holding the personal master password when that password was typed, not
  only when it came from the keychain.
- Error messages no longer quote what they were given: a failed `bw` call (the item being stored),
  unparseable hook input or settings, a command that cannot be started, a value with a NUL.
- `migrate --to local`: two references that would get one name in the local vault (a field `dsn`
  of `Sentry` and an item called `Sentry (field dsn)`) are both left where they are, and a name is
  rewired only if it still holds the reference the plan was made from.
- `claude-setup` works when there is no `settings.json` yet, keeps its backup private (`0600`,
  never over an existing file) and replaces the settings in one step.
- `rekey` no longer deletes the new keychain key when something fails after the vault was sealed
  with it.
- A first `wire` creates the configuration directory `0700` (it was the default, `0755`).
- `unwire` refuses a name that is not a variable name, so it cannot remove a provider's login from
  `auth.json`.
- MCP: `only` must be a list of names (anything else used to mean "everything"), malformed
  messages get an error instead of ending the server, and a command that ignores its timeout is
  killed after 5 more seconds.
- Calls to `bw` that reach the server: the lock between processes has an owner, is kept alive while
  held, and a waiter gives up after a minute instead of taking it over.
- CI: actions are pinned to commits, `mcp-publisher` is checked against its release digest before
  it runs, dependencies install without their scripts, a tag is published only if its commit is on
  `main` with CI green, and the check for AI attribution covers more names.

### Changed
- `wire` adds the value to the hook index at once (when the vault is open); `get`, `inject` and
  `api-key` say so when they cannot update that index (other commands do not).
- `scan` finds a value that spans lines.
- `audit.jsonl` also records `api-key` and what pi's commands add, wire and rotate.
- README: what is and is not masked in `auth.json`, what `--only` removes, the pi lock, Windows
  limits, and what "nothing is written" means for an `import` dry run.


## [0.10.5] - 2026-11-13

The last finding of the independent review (round 3, of 0.10.4).

### Security
- A keyshroud command that stalled for over 30 seconds just before replacing pi's `auth.json` could
  still overwrite what pi itself had saved meanwhile: pi broke the stale lock, wrote, and keyshroud's
  rename then landed on top. The lock keyshroud takes beside `auth.json` now holds its owner's
  token, as the vault's does, so pi (which removes a stale lock with `rmdir`) waits and then reports
  the lock instead of breaking it. A lock left by a keyshroud that was killed mid-write is cleared by
  the next keyshroud command that reads the wiring. And the new text of a write now waits inside
  that lock until it is renamed into place, so once the lock is gone, whatever removed it, a stalled
  writer has nothing left to write.

### Changed
- README: what keyshroud cannot add to the lock pi keeps on its own `auth.json`.

## [0.10.4] - 2026-11-13

Fixes from the second round of the independent review (of 0.10.3).

### Security
- After `lock`, a process that still held a passphrase or Touch ID vault in memory gave it back for a
  `vault.json` edited to name a key that needs no session and given back its size and mtime. Whether
  a session is needed is now decided by the vault the process opened, and the cached vault is used
  only for the exact bytes it was opened from (a digest, not the file's inode, size and mtime).
- A `BW_SESSION` that came with the environment (an MCP server started by a shell or by keyshroud
  that had one) was trusted for an hour, past `lock` and past the session's end. A token that is
  keyshroud's own session now ends with that session; any other is checked with bw on every use;
  the MCP server started after an update no longer gets a copy of keyshroud's session; and a failed
  unlock drops the items held in memory.
- A command that stalled for over 30 seconds could still replace `env.json`, `auth.json` or the hook
  index with what it had read before: the lock was checked before its temporary file was written,
  and not at all for the index. It is now checked once the new text is on disk, for all three.
- Two links to one `auth.json` (pi's and omp's, say) each had their own lock, so writers through both
  could drop each other's entries or temporary files. They now share a lock on the file they point to,
  and wiring a name that is already wired to the same reference is not an error.

## [0.10.3] - 2026-11-13

Fixes from an independent review of 0.10.2 (`docs/security-review-2026-11-13-astra.md`).

### Security
- After `lock` (or a session's end), a process that still held a passphrase or Touch ID vault in
  memory, such as an MCP server or pi, reopened it for session files that anyone could write: it
  checked that the files were consistent, not that they held the vault's key. A cached vault now stays
  open only under a session that holds its key, and a session that does not open the vault is removed.
- `lock` in another process did not reach a running MCP server on Vaultwarden, which went on using
  its own copy of the session and of the items for up to an hour. It now checks the session file
  before each use.
- The pi extension let a secret be wired to `NODE_OPTIONS`, `PATH` and the other variables that change
  what programs load, and injected them. Those names are now refused there and never injected.
- `inject` with two fields of one item added only the last to the hook index; two commands adding to
  the index at once could drop each other's entries. Both keep every value now.
- The Claude Code hook also masks a secret that a tool returns as a JSON number or as a property name.
- A command that stalled for over 30 seconds while writing `env.json` or `auth.json` could replace
  what another command had written since. It now stops with "lost the lock", as vault writes do.

### Changed
- README and SECURITY.md say what the vault's integrity check does not cover: an older copy put back,
  and a Touch ID vault replaced by a new one made for the same Secure Enclave key.

## [0.10.2] - 2026-11-12

### Security
- A secret stored with a trailing line break or spaces was masked only when printed with them: a shell
  that expands `$NAME` drops them, and the value then showed in the clear. It is now masked without its
  padding too.
- A secret of several lines or a JSON document (an SSH or PEM key, a service account file) was masked
  only as one exact block, so a tool that shows it with line numbers, as a diff, or re-formatted let it
  through. Each run of 20 or more letters, digits and `+/=_-` in such a value (in JSON: in its string
  values) is now masked as well, in `run`, the MCP server, pi/omp and the Claude Code hook.
- `get`, `inject` and `api-key` add what they print to the hook index first, so a Claude Code hook also
  masks a value no name is wired to.
- Env files and wiring can no longer set `SHELL`, `ComSpec`, `PATHEXT`, `PSModulePath`, `SystemRoot`,
  `windir`, `DOTNET_STARTUP_HOOKS`, `LUA_INIT*`, `PHPRC`, `PHP_INI_SCAN_DIR`, `PYTHONUSERBASE`,
  `R_PROFILE*`, `R_ENVIRON*`, `GOFLAGS`, `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER` or
  `ELECTRON_RUN_AS_NODE`, which make a program load or run something else.

### Changed
- The hook index kept every session token it had ever seen (one per unlock); it now keeps the newest
  four, and is rewritten only when something in it changes.
- The Claude Code session context tells the agent to pass `--only NAME` to `keyshroud run`, so a
  command gets the secrets it needs instead of every wired one.

## [0.10.1] - 2026-11-12

### Fixed
- Over SSH with a key, Windows can refuse DPAPI (`Access is denied`, or `Key not valid for use in
  specified state`), since such a login has no Windows password; on a test machine it came and went. keyshroud said the vault opened only for the Windows user who created it; it now names the
  SSH session as the cause and says to use the desktop or RDP session, or a passphrase vault.

## [0.10.0] - 2026-11-12

### Changed
- Local vault items are now referenced as `keyshroud://Item` (`keyshroud://Item/notes`,
  `{{ keyshroud://Item }}` in templates). Everything keyshroud writes uses it: wiring, `.env.refs` from
  `import`, `list`, `rm` and messages. `local://Item`, the first spelling, is still read everywhere, so
  existing wiring and committed `.env.refs` files keep working unchanged. The backend is still called
  `local` (`--to local`, `KEYSHROUD_BACKEND=local`).

## [0.9.5] - 2026-11-11

### Fixed
- Windows PowerShell drops `--` when it runs npm's `keyshroud.ps1`, so `keyshroud run -- <cmd>`
  failed with the usage text there. Without `--`, the command now starts at the first argument that is
  not one of `run`'s own options.
- DPAPI on Windows waited only 30 seconds for PowerShell, which can take a minute to start on a slow
  or busy machine: creating a vault failed with "DPAPI could not protect the key", and opening one
  said it belonged to another Windows user. It now waits two minutes and says when PowerShell did not answer.

## [0.9.4] - 2026-11-11

### Fixed
- Several commands asking for the vault at once could open two dialogs or Touch ID sheets: one
  that found no dialog lock yet then removed the lock another had just taken. Only a stale lock that
  is still unchanged is removed now.

## [0.9.3] - 2026-11-11

### Changed
- Runs on Node.js 18.19 or newer (was 22.18), so the Node.js that Ubuntu 24.04 and Debian 13 install
  with apt is enough. CI runs the whole test suite against the built CLI on Node 18.19 and 20.
- The agent install guide (`keyshroud.dev/install.md`) says how to install Node.js on each OS, asking
  the user first, and how to install without sudo when `npm install -g` fails with `EACCES`.

## [0.9.2] - 2026-11-11

### Added
- `keyshroud migrate --to local [--yes]` moves off Vaultwarden: every Vaultwarden item a wired name
  uses is copied into the local vault, read back, and the names are rewired to it; the local vault then
  becomes the default for new items. Fields other than the password become items of their own. A dry run
  unless `--yes`; Vaultwarden keeps the originals, and the previous references are saved to
  `migrate-local-<time>.json` (references only, `0600`).

## [0.9.1] - 2026-11-11

### Added
- `keyshroud unlock --stdin` reads a passphrase vault's passphrase from stdin, for CI jobs and
  containers: copy the encrypted `vault.json` in and keep only the passphrase in the CI's secret store.
  It opens an existing vault only (a new passphrase is still chosen in a terminal), and its session
  ends after 30 minutes.

## [0.9.0] - 2026-11-11

### Added
- A Touch ID key for the local vault on Macs (`KEYSHROUD_VAULT_KEY=secure-enclave`). The vault key is
  wrapped to a P-256 key in the Mac's Secure Enclave and opens only after Touch ID (or the Mac's
  password); a session then lasts 30 minutes, as with a passphrase. The helper is built from
  `src/touchid.swift` on first use (needs the Xcode Command Line Tools). Hooks, `status` and `doctor`
  never ask; over SSH keyshroud says to run `keyshroud unlock` at the Mac.
- `keyshroud rekey [--to TYPE]`: a new key and vault id for the local vault, between keychain,
  secure-enclave, passphrase and dpapi. Terminal only; it always proves the current key afresh.
- `keyshroud list`: item references and the variables wired to them, names only.
- `keyshroud rm --item ITEM [--yes]`: deletes an item and unwires it. A dry run unless
  `--yes`; `--yes` needs a terminal, or Touch ID on a Mac. bw items only on keyshroud's own agent
  account (moved to the bw trash); the apiKeyHelper's item is refused.

### Changed
- Wiring (which variable points at which item) now lives in keyshroud's own
  `~/.config/keyshroud/env.json`. pi's and omp's `auth.json` are written only when that agent is
  installed (its `~/.pi/agent` or `~/.omp/agent` directory exists) or `--target` names it, so a
  machine without them no longer gets those directories. Names already in an `auth.json` keep
  working; `unwire` without `--target` clears a name from all three files.
- An unknown `KEYSHROUD_VAULT_KEY` value is now an error instead of being ignored.
- A second local unlock dialog waits for the one already open and uses its session.
- The Save dialog also warns against typing the Mac's password.

### Fixed
- Two processes asking at the same moment could both take the dialog lock (one read the lock file
  before the other had written to it) and show two dialogs.

### Note
- 0.8.x cannot read a Touch ID vault (format v2). Run `keyshroud rekey --to keychain` before
  downgrading.

## [0.8.0] - 2026-11-02

### Added
- A local encrypted vault, the default on a machine that has never used
  keyshroud with Vaultwarden. `~/.config/keyshroud/vault.json` is AES-256-GCM
  (item names included); its key is in the macOS keychain, the Linux Secret
  Service or Windows DPAPI, or is derived from a passphrase (scrypt) where none
  of these works (containers, servers, SSH, Linux without systemd's `busctl`).
  No account, no server and no `bw`: after `npm i -g keyshroud`, the first
  `keyshroud add` creates it.
- `local://Item` references (also `/notes` and `/id`) in env files, templates,
  `get` and `inject`. pi/omp auth.json entries are written as
  `!keyshroud get 'local://Item'`, which pi/omp can run without the extension.
- `--item local://Name` or `--item bw://Name` picks the vault for one item in
  `add`, `rotate`, `wire` and `api-key`; `import` writes `local://` references.
- `KEYSHROUD_BACKEND=local|bw` and the file `~/.config/keyshroud/backend`
  choose the default vault. `KEYSHROUD_VAULT_KEY=keychain|dpapi|passphrase`
  chooses how a new local vault keeps its key.
- Passphrase vaults: `keyshroud unlock` creates one in a terminal (typed twice,
  at least 12 characters) and opens 30-minute sessions. `lock` and the end of a
  session also close it for MCP servers and pi sessions that are already running:
  pi removes its values from its environment before the next tool or `!command`.

### Changed
- A machine that used keyshroud 0.7 keeps Vaultwarden as the default: a `bw`
  login, keyshroud's own files, `BW_SESSION`, `bw://` or `!bw` entries in
  auth.json, or the master password in the keychain decide it, and the choice
  is written to `~/.config/keyshroud/backend`. `setup` switches to Vaultwarden.
- `status`, `doctor`, `unlock`, `lock`, the MCP `vault_status` tool and the pi
  extension describe the local vault when it is the default, without starting `bw`.
- Messages show paths in your home directory as `~/…` (not on Windows).

### Fixed
- An error while parsing `bw` output no longer quotes that output, which can
  hold a secret.
- `keyshroud lock` on a machine with no vault says there is nothing to lock.
- On Windows, keyshroud no longer starts `security` or `secret-tool` by bare
  name, which Windows looks up in the current directory first.

## [0.7.6] - 2026-10-24

### Added
- On a Mac, when bw has lost the agent account's login and the master password
  is in the keychain, keyshroud asks for Touch ID (or the Mac's password) and
  logs back in by itself. `setup` remembers the account's email and server in
  `~/.config/keyshroud/account.json`, since bw forgets both on logout; `doctor`
  shows whether a relogin is possible.

### Fixed
- `doctor` no longer takes minutes when bw is logged out: it says so for each
  name instead of trying to resolve every one.

## [0.7.5] - 2026-10-20

### Fixed
- Any `bw` release works, including 2026.9 and later on Vaultwarden before
  1.37.4. Those `bw` releases save the login and then exit with
  `KeyIdBackfillError`; `setup` and the API-key login now go on when `bw` is
  logged in anyway. The first unlock after upgrading `bw` fails its data
  migration in the same way, so keyshroud tries once more. Tested with `bw`
  2024.12 to 2026.10 on Vaultwarden 1.37.3, and 2025.6 to 2026.10 on 1.37.4
  (Vaultwarden 1.37.4 refuses new items from older `bw` releases).
- `doctor` no longer tells you to stay on `bw` 2026.8.0, and the install
  commands no longer pin it.

## [0.7.4] - 2026-10-20

### Fixed
- `bw` commands that talk to the server (sync, login, unlock, create, edit,
  delete) run one at a time across every keyshroud process on the machine.
  Vaultwarden replaces the refresh token on each use, so two agents refreshing
  at once could leave bw with a rejected token, and bw then logged the machine
  out for every agent.
- When bw has lost its login, the unresolved-names message says so and how to
  log in again, instead of listing the names with no reason.

## [0.7.3] - 2026-10-19

### Added
- `keyshroud mcp` picks up an update by itself: once `npm i -g keyshroud@…`
  puts a new version on disk, the running server hands requests to a server
  started from the new files, so MCP clients need no restart. Servers started
  before this release need one last restart. `vault_status` shows the version
  that answered.

## [0.7.2] - 2026-10-19

### Security
- Windows: an argument with a line break to a `.cmd`/`.bat` file is refused;
  cmd.exe would run what follows as a command, with the secrets in its
  environment (BatBadBut).
- The trial unlock behind the master-password refusal keeps a session's end only
  up to one session length, so an end date written into the session file no
  longer survives it.

### Fixed
- A logged-out `bw` is reported before anyone is asked for the master password,
  with how to log in again, instead of a request to run `keyshroud unlock`.
- `setup` run again after a logout no longer assumes Bitwarden cloud when no
  `--server` is given; only a first setup does.
- `migrate` asks for the personal master password in a terminal when it is not
  in the keychain.
- `secrets_list` says why names are unresolved; `run` exits 127 for a missing
  command; `keyshroud doctor | head` no longer prints a stack trace; a failed
  `setup` login no longer claims keyshroud switched to the new login.
- Windows: plain words reach a `.cmd`/`.bat` unchanged, so a batch file that
  reads `%1` works again; the lock timer also locks with `BW_PRETTY=true`.

## [0.7.1] - 2026-10-19

### Security
- `setup` from an agent's shell no longer generates the agent account's master
  password and puts it on the clipboard, where the agent could read it. It opens
  the signup page and you pick the password there; `setup --registered` asks for
  it in a dialog. `--confirm-unlock` and `--unattended` need a terminal.
- `add`, `rotate` and `secrets_request` always check a value against the vault
  unless it matches the stored master password or its hash, so a decoy
  `master-password` file no longer turns the refusal off.
- The lock timer asks `bw` whether its own token still works instead of trusting
  the session file, so rewriting that file no longer keeps a session open.
  `KEYSHROUD_SESSION_TTL_MS` is capped at a day.

### Fixed
- `env` lists wired names while the vault is locked.
- `setup` without `--server` uses Bitwarden cloud when `bw` has no server set.
- Install commands pin `@bitwarden/cli@2026.8.0`; the docs give the
  `keyshroud-…` keychain names used after `setup`, say that Windows has no
  keychain support, and the translations cover Windows and the CLI-first setup.

## [0.7.0] - 2026-10-19

### Changed
- keyshroud no longer needs a stored master password. When the vault is locked
  and a command needs a secret, it asks: a masked prompt in a terminal, a native
  dialog on the desktop (a waiting agent command continues once you unlock), or,
  over SSH, a message to run `keyshroud unlock`. A master password already in the
  keychain or in `~/.config/keyshroud/master-password` still unlocks without asking.
- Sessions end after 30 minutes (`KEYSHROUD_SESSION_TTL_MS`). A background timer
  runs `bw lock` then, so a copied session token stops working too. It follows the
  clock, so time a laptop spends asleep counts. Without `setup`, keyshroud shares
  bw's default login, so this also ends a `bw` session you opened yourself.
- `setup` no longer stores the agent account's master password unless you pass
  `--confirm-unlock`; from an agent's shell the generated password goes to the
  clipboard only, and `setup --registered` asks for it in a dialog.

### Added
- `unlock --unattended` and `setup --unattended` for hosts nobody sits at: they
  always ask in a terminal (never in a dialog an agent could open), then open a
  session without an end. A wrong password leaves the running session alone. Unlike a master-password file,
  a leaked session cannot log in elsewhere or change the password.
- `doctor` reports where the master password is stored, if anywhere, and when the
  session ends.
- Windows support (tested on Windows 10, Node 22): `bw`, `npm` and other npm CLIs
  installed as `.cmd` shims run without a shell (other `.cmd`/`.bat` files through
  `cmd.exe`), the unlock and secret dialogs are a PowerShell window, the lock timer is
  a detached Node process, `secrets_run` uses `cmd.exe`, and the clipboard and signup
  page work. Over `ssh -t`, Windows ends the timer with the SSH session; that session
  then ends on the next call. System tools (`powershell`, `clip`, `taskkill`,
  `explorer`) run by absolute path, and a command that is not on `PATH` fails
  instead of running a file of that name from the current directory.
- `doctor` warns when `bw` 2026.9 or later talks to a self-hosted server: those
  releases cannot log in to Vaultwarden yet (`KeyIdBackfillError`, vaultwarden#7750).

### Fixed
- `add` and `rotate` still refuse the master password as a secret when it is not
  stored: keyshroud keeps a scrypt hash of a typed master password for that check,
  and tries the value against the vault when that file is missing or altered.
- A command waiting for another command's unlock dialog asks again when that
  dialog closes without unlocking, instead of waiting five minutes.
- Running `setup` again on a logged-in agent account keeps the open session.
- `run` and `secrets_run` mask a `~/.config/keyshroud/master-password` file that a
  command prints.
- `setup` works on a host whose keyring is locked (SSH): it no longer needs the
  keychain.
- A wrong master password says so instead of printing bw's decryption errors.

## [0.6.2] - 2026-10-18

### Fixed
- A locked vault whose master password could not be read made every command hang
  on `bw`'s hidden master-password prompt (20 s per `bw` call). keyshroud now runs
  `bw` with `BW_NOINTERACTION`, so it fails at once.
- A locked Linux keyring (no desktop login, e.g. over SSH) is reported as
  `keyring=locked` by `doctor` instead of `missing`; `run` and `secrets_run` say
  why names are unresolved, and storing a keychain entry fails instead of waiting
  forever for an unlock prompt.
- `setup` no longer switches keyshroud to the new agent login before that login
  works: a run that stops early (no clipboard over SSH, waiting for signup, or a
  failed login) leaves the personal login in place.
- An empty literal (`NAME=`) in an env file reaches the command instead of being
  reported as unresolved.
- The Claude Code SessionStart hook says wired secrets could not be resolved
  instead of claiming none are wired.

## [0.6.1] - 2026-10-18

### Changed
- CLI first. The Claude Code plugin no longer starts an MCP server: Claude runs
  `keyshroud` from its Bash tool, the hooks still mask tool results, and no tool
  schemas sit in the context. Add the server yourself with
  `claude mcp add keyshroud -- keyshroud mcp` if you want it.
- Codex, OpenCode, Gemini CLI and Cursor's agent are set up with the skill
  (`npx skills add dinhkarate/keyshroud`) and the CLI instead of MCP. The MCP
  server stays for clients without a shell, such as Claude Desktop.

## [0.6.0] - 2026-10-17

### Added
- `setup --email`: keyshroud gets its own `bw` login on a dedicated agent account
  (`~/.config/keyshroud/bw`, keychain entry `keyshroud-master-password`), so agents
  can no longer unlock your personal vault. `--confirm-unlock` (macOS) makes the
  keychain ask before every unlock. Run from an agent's shell, it generates the
  agent account's password, stores it over stdin, and hands it to you on the
  clipboard for the signup page.
- `migrate`: copies the items your wired names reference from the personal vault
  into the agent account (dry run unless `--yes`, names only, originals kept).

## [0.5.3] - 2026-10-15

### Security
Fixes from an independent audit and a multi-model review of 0.5.2.
- The native dialog could be used by a prompt-injected agent to phish new
  secrets, including the vault master password. It now says a program asked for
  it and warns against the master password, refuses multi-line, control or bidi
  characters and names over 120 characters, refuses a value equal to the master
  password, opens one at a time with a 30 s pause after a cancel, and is audited.
  zenity runs with `--no-markup`.
- Env files could set `PATH`, `NODE_OPTIONS`, `LD_PRELOAD` and other loader
  variables, so a cloned repo's `.env.refs` could run code. They are rejected
  in env files, refused by `add`/`wire`/`secrets_request`, and never injected.
- Streaming redaction leaked most of a secret longer than 4096 characters.
- `secrets_run` could return a partial secret when output hit the collection
  limit; the cut tail is now dropped before masking, with per-stream budgets.
- `import` missed `*_PASS`, URL passwords with no username, hex keys, and known
  key formats in names containing `PUBLIC`; `.env.refs` is now written `0600`.
- `inject -o` replaces a planted symlink instead of writing through it; temp
  files use random names and exclusive creation.

### Changed
- `add`/`rotate` read stdin only with `--stdin`; a multi-line paste into the
  `*` prompt is drained and refused instead of reaching the shell.
- `secrets_request` checks names and existing items before opening the dialog,
  reports auth.json conflicts instead of claiming success, and returns errors.
- Item names with leading or trailing spaces are refused (they shadowed
  existing items). `add`, `rotate` and `secrets_request` refresh the redact
  index and write to the audit log.

## [0.5.2] - 2026-10-15

### Added
- `keyshroud import`: moves the secrets in a `.env` into the vault and writes
  `.env.refs`. Dry run with names only by default, `--yes` to write; values are
  verified after storing, never printed, and `--replace` rewrites the source
  atomically without a backup.

- `add`/`rotate` without a terminal, and the `secrets_request` MCP tool, open a
  native hidden-input dialog (macOS `osascript`, Linux `zenity`/`kdialog`), so
  an agent can start the command and the user only pastes. `--dialog` forces it.

### Changed
- The `add` and `rotate` prompts echo `*` per character (a count after 24) so
  typing and pastes are visible without showing the value; Backspace, Ctrl-U
  and Ctrl-C work as in a password prompt.

## [0.5.1] - 2026-10-14

### Added
- `mcpName` in `package.json` and a `server.json` for the official MCP Registry
  (`io.github.dinhkarate/keyshroud`).

### Fixed
- `bin` path written as `dist/cli.js` so `npm publish` no longer rewrites it.

### Docs
- README: supported agents table, use cases, FAQ, demo GIF; Vietnamese,
  Simplified Chinese and Japanese translations; OpenCode v2 setup via
  `opencode mcp add`; `approval_mode` note for non-interactive `codex exec`.

## [0.5.0] - 2026-10-13

First public release, renamed from `pi-vaultwarden` to **keyshroud**.

### Added
- `bw://item[/field|/fields/name]` references, including `username`, `notes`,
  `uri`, `id`, custom fields and TOTP codes.
- `run --env-file` for commit-safe reference files, `--only` for least
  privilege, and streaming output masking (on by default when not a TTY).
- `inject` template rendering into `0600` files, `redact` filter, `scan` leak
  finder, `lock`, append-only `audit.jsonl` (names only).
- MCP stdio server: `secrets_list`, `secrets_run`, `secrets_request`,
  `vault_status`.
- Claude Code plugin: SessionStart + PostToolUse redaction hooks, MCP server,
  skill.
- pi/omp `tool_result` redaction of every tool result.
- Test suite against a fake `bw`; CI; compiled `dist/` so the CLI runs from
  `node_modules`.

### Changed
- Default cache TTL is 1 hour (`KEYSHROUD_CACHE_TTL_MS`; was 7 days via
  `PI_VAULTWARDEN_CACHE_TTL_MS`).
- Config moved to `~/.config/keyshroud/`.
- pi commands renamed: `/vault_add`, `/vault_wire`, `/vault_rotate`,
  `/vault_status`; tools `vault_add_secret`, `vault_status`.
- `/secret` no longer needs a hard-coded local model; the planner is optional
  (`KEYSHROUD_PLANNER_URL`).
- Duplicate vault item names fail closed instead of picking one.

- `run` and MCP `secrets_run` strip `BW_SESSION`, `BW_PASSWORD`,
  `BW_CLIENTID` and `BW_CLIENTSECRET` from the child environment.
- Env files (`--env-file`, MCP `env_file`) reject `!command` values, including
  legacy `!bw get …` lines; auth.json still accepts them.
- `run` exits with 128+N when the child dies from signal N.
- auth.json writes refuse to replace an unparseable file, use pi's directory
  lock (`auth.json.lock/`), and write through symlinks.

### Removed
- Hard-coded server URL and personal infrastructure defaults.

### Migration from pi-vaultwarden
- Existing `!bw get password '…'` auth.json entries keep working unchanged.
- Rename `PI_VAULTWARDEN_CACHE_TTL_MS` → `KEYSHROUD_CACHE_TTL_MS`.
- Move `~/.config/pi-vaultwarden/master-password` (if used) to
  `~/.config/keyshroud/master-password`.
- Replace `pi install @piskill/pi-vaultwarden` with `pi install npm:keyshroud`.
