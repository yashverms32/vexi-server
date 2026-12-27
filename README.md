# Vexi Server

An MCP server that gives Claude tools for your own life: check your servers, search your notes, keep a list of reminders and tasks, and hand work to a Claude project. Ask by voice or text in any Claude app.

This is a personal project, published so others can read it, borrow from it or run it. [vexi-voice](https://github.com/yashverms32/vexi-voice) adds a wake phrase on a laptop and an iPhone app, using the same tools.

## Tools

Each tool appears only when it's set up.

| Tool | What it does | Limits |
| --- | --- | --- |
| `services_status` | Checks whether the websites and services you list are up, and how fast they answer | Sees only what a visitor could |
| `home_server_status` | Reports a Proxmox server's processor, memory, disks, containers and last backup | Read-only |
| `search_notes`, `read_note` | Search and read Markdown notes in the GitHub repos you choose | Leaves out the files you block |
| `save_note` | Saves a note, a dated reminder or a task | 50 a day, to one repo |
| `list_saved_notes` | Lists what you saved, by kind, date or topic | Hides finished notes unless asked |
| `update_note` | Changes a saved note or marks it done | 100 a day, and never deletes |
| `send_instruction` | Hands a request to one of your Claude projects | 20 a day, only to projects on your list |

## How it fits together

```mermaid
flowchart LR
  C["Claude apps"] -->|"Cloudflare Access sign-in"| T["Cloudflare Tunnel"]
  T --> P["Vexi, public copy"]
  A["vexi-voice"] -->|"its own key, inside Docker"| P
  D["Your own devices"] -->|"Tailscale"| R["Vexi, private copy<br/>status tools only"]
  P --> G["Notes on GitHub"]
  P --> H["Proxmox, read-only"]
  P --> W["Your websites"]
  R --> H
  R --> W
```

The two copies run the same image in separate containers on separate networks. The private one has no sign-in, so the tunnel can't reach it.

## Security design

This server can read private notes and write to a repo, and an AI model decides when to call it. So the rules live in code:

- **Two checks on every sign-in.** Cloudflare Access decides who gets in, then Vexi verifies Cloudflare's signature, audience and email itself. One wrong Cloudflare setting can't let a stranger in.
- **It fails closed.** The public copy won't start without its sign-in settings. It also won't start with notes turned on until you've said which files to block, even if the answer is none.
- **Small keys.** Reading notes, saving notes and starting Claude use three separate keys, and Vexi refuses to share one between them. The Proxmox key can only look.
- **Untrusted text stays out.** What a monitored service replies is never passed on to Claude, because a hacked service could use it to give orders. Notes are marked as information, not instructions.
- **Limited damage.** There's no delete, saving has a daily limit, and anything that looks like a password or key is refused. Git keeps every old version.
- **Locked-down containers.** Read-only disk, an ordinary user, no extra privileges, and memory and process limits.

Found a security problem? See [SECURITY.md](SECURITY.md).

## Try it

You need Node 24 or newer.

```bash
npm ci
cp config.example.json config/vexi.json
npm run check
npm run dev
```

`npm run check` runs the status checks once and prints the results. The example addresses aren't real services, so expect problems until you put in your own. `npm run dev` serves MCP at `http://127.0.0.1:3000/mcp`.

## Settings

Names and addresses go in `config/vexi.json`. Keys go in `.env`. Git ignores both.

<details>
<summary>config/vexi.json</summary>

| Field | Purpose |
| --- | --- |
| `services.name`, `services.about` | What to call the group of services, and one phrase about it |
| `services.list` | 1 to 30 services, each with a `name` and `url` |
| `expectStatus` | The HTTP status a healthy service gives. Default 200 |
| `expectJson` | Values a healthy JSON reply must have, such as `"archive.status": "ok"` |
| `behindLogin` | Set to true when a login page answers first, so Vexi doesn't claim more than it saw |
| `homeServer.name` | What you call your Proxmox server |
| `notes.about`, `notes.startWith` | What your notes cover, and which to read first |
| `notes.blockedFiles` | File names Claude must never see, in any folder, each ending in `.md`. Required when notes are on |

An unknown field or a bad value stops Vexi at startup and names the field.

</details>

<details>
<summary>.env</summary>

| Setting | Purpose |
| --- | --- |
| `ALLOWED_HOSTS` | Host names that may reach the private copy |
| `PROXMOX_URL`, `PROXMOX_TOKEN` | Home server status. Use a token with the PVEAuditor role |
| `COMPOSE_PROFILES=public` | Turns on the public copy |
| `PUBLIC_HOST`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_EMAILS` | Cloudflare Access sign-in |
| `NOTES_REPOS`, `NOTES_GITHUB_TOKEN` | Repos to read, with a fine-grained token that has only Contents: read |
| `SAVE_REPO`, `SAVE_GITHUB_TOKEN` | One private repo for saved notes, with its own Contents: read and write token |
| `NOTES_TIME_ZONE` | For dates and daily limits |
| `DISPATCH_URL`, `DISPATCH_TOKEN` | Starts a Claude routine after an instruction is saved |
| `APP_KEY_SHA256` | The SHA-256 hash of vexi-voice's key |

</details>

Projects for `send_instruction` are listed in `projects.md`, at the top of the save repo:

```markdown
## Garden
- Also called: the garden project, yard
- About: Planting plans and watering.
```

A name that isn't on the list is refused with the choices. Vexi never picks the closest match.

## Run it in Docker

```bash
cp .env.example .env
cp config.example.json config/vexi.json
chmod 644 config/vexi.json
docker compose up -d --build
docker compose ps
```

The container runs as an ordinary user, so `config/vexi.json` has to be readable by everyone on the machine (that's the `chmod`). Keep keys out of it. If the container keeps restarting, check that first.

After about 30 seconds, it should say `healthy`. The private copy listens only on the machine itself, so use something like `tailscale serve` to reach it from your other devices.

To connect Claude:

1. In Cloudflare Zero Trust, make an Access application for your address with Managed OAuth on, allowing only your email.
2. Fill in the sign-in settings and `COMPOSE_PROFILES=public` in `.env`, then start it again.
3. Route your tunnel to `http://vexi-public:3000` over the Docker network `vexi-public`, then add the DNS record.
4. In Claude, add a custom connector with `https://your-address/mcp`.
5. Check that a second account is refused.

To cut Claude off at once, run `docker stop vexi-public`. If you change the tools, reconnect Claude and start a new chat.

## Tests

`npm test` checks the types and runs the tests against fakes, so nothing real is contacted. They cover sign-in, blocked files, daily limits, dropped connections and what happens when a reply is malformed or hostile.

## Licence

[MIT](LICENSE)
