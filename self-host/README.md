# Self-hosted stack

For one-command setup (recommended), install the `tulipfarm` CLI and run `tulipfarm web`:

```sh
curl -fsSL https://tulipfarm.ai/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
tulipfarm web
```

See [other installation options](../README.md#other-installation-options) in the root README to run from `npx` or from source.

## Before you start

Start Docker with the Compose plugin on macOS or Linux. Chat also needs a model. Use a provider you configure at startup or [set up Ollama](#use-a-local-ollama-model-for-chat).

- **Downloads and disk:** The CLI archive is about 2 MB. The first launch also downloads several GB of Docker images. On Apple silicon the images for the stack with Temporal totaled about 12 GB in Docker's listing, before accounting for shared layers. That's not the network transfer size. Budget at least 20 GB free **inside Docker** for images and working space, plus room for your data. The optional Qwen model downloads another 2.5 GB on the host.
- **Memory:** We ran Docker and local Qwen together on a 16 GB Mac. Memory was tight. This is a tested configuration, not a minimum. If memory is limited, choose a remote model only if you can share the relevant data with that provider.
- **Time:** Allow several minutes for the initial pull. Once Compose finished, API readiness took from seconds to just over two minutes in local runs. CLI 0.1.5 waits up to five minutes for health. If it times out, [check status and logs](#follow-logs-when-startup-stalls) before restarting.

### Install a specific CLI release

The installer follows the latest release. For a reproducible installation, set
`TULIPFARM_VERSION` to a release's version number:

```sh
curl -fsSL https://tulipfarm.ai/install.sh | TULIPFARM_VERSION=0.1.4 sh
tulipfarm --version   # 0.1.4
```

Use the version number, not the release tag: the installer turns `0.1.4` into
the tag `cli-v0.1.4`, so `TULIPFARM_VERSION=cli-v0.1.4` or `v0.1.4` fails to
download. Leave the variable unset to install the latest release. Versions are
listed on the [releases page](https://github.com/TulipFarm/tulipfarm/releases).

### If `tulipfarm` is not found

The installer writes `~/.local/bin/tulipfarm` (or into `TULIPFARM_BIN_DIR`) and
does not edit your shell profile, so an `export PATH=...` typed in one terminal
does not reach new ones. To check:

```sh
command -v tulipfarm                 # prints nothing when the directory is not on PATH
ls -l "$HOME/.local/bin/tulipfarm"   # the installed file
"$HOME/.local/bin/tulipfarm" --version
```

If the file is missing, run the installer again. If it exists, add the directory
to your shell's startup file and open a new terminal:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc    # zsh, the macOS default
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc   # bash
```

On macOS, bash login shells read `~/.bash_profile` rather than `~/.bashrc`.

### Find the local URL when port 3080 is busy

`tulipfarm web` serves `http://127.0.0.1:3080` by default. If another service
already uses that port, the launcher leaves it running, picks the next free port
and says so before it starts:

```text
Port 3080 is in use; using 3081.
...
TulipFarm is ready at http://127.0.0.1:3081
```

The port is saved, and later runs try it first. To find the URL again, run
`tulipfarm status` and read the `URL:` line. Pass `--port <n>` to choose a port
yourself; the launcher then uses exactly that port and does not move to another
one if it is taken. Pass `--no-open` to start without opening a browser, for
example over SSH, and open the reported URL yourself.

### Stop, restart and reset

`tulipfarm stop` and `tulipfarm web` keep your records. `tulipfarm reset` deletes
them and cannot be undone, so it asks you to type `reset` first; without a
terminal it refuses unless you pass `--confirm`.

| Command           | Containers          | Data                                                                    |
| ----------------- | ------------------- | ----------------------------------------------------------------------- |
| `tulipfarm stop`  | Stopped and removed | Kept: Docker volumes and the `~/.tulipfarm` settings and secrets        |
| `tulipfarm web`   | Started again       | Kept: reuses the same volumes, settings and providers                   |
| `tulipfarm reset` | Stopped and removed | **Deleted**: every TulipFarm volume and the whole `~/.tulipfarm` folder |

`TULIPFARM_HOME` replaces `~/.tulipfarm` when set.

### Follow logs when startup stalls

If the API is not healthy in time, `tulipfarm web` stops waiting and names the
URL it checked:

```text
Timed out waiting for http://127.0.0.1:3080/v1/health. Run `tulipfarm logs api` to inspect startup.
```

`tulipfarm logs api` follows only the API's output. `tulipfarm logs` follows
every service at once, interleaved, and `tulipfarm logs <service>` follows any
other service listed by `tulipfarm status`. Both keep printing new lines until
you press Ctrl+C. That stops only the log view; the containers keep running.
Then check the workspace again:

```sh
tulipfarm logs api   # Ctrl+C to stop following
tulipfarm status     # Health: healthy (200) once the API is ready
```

Logs can contain secrets, email addresses and workspace data. Before you share
an excerpt, copy only the lines around the error and redact sensitive values.

### Use a local Ollama model for chat

Regular chat sends tool definitions with your message. A 4,096-token window can be too small even for a short question. With Ollama running locally, use CLI 0.1.4 or later to create a separate model with a larger window:

```sh
ollama pull qwen3:4b-instruct
tulipfarm ollama-setup qwen3:4b-instruct
tulipfarm web --reconfigure
```

Connect Ollama when prompted. In chat, select `tulipfarm-qwen3:4b-instruct (Ollama)` rather than the original model. Run `ollama ps` during a reply to check the active context.

The new model uses more memory and reserves 28,672 tokens: 24,576 for input and 4,096 for output. You can substitute another installed local model that supports tools and at least that context length. Setup leaves the original model and global settings unchanged. If the alias already exists, setup stops rather than overwriting it.

## Try Sales Assistant

Use a sample workspace you own. The [Sales Assistant package](https://packages.tulipfarm.ai/packages/sales-assistant/) starts read-only. It includes one agent, three fictional leads and no email tool.

1. Finish onboarding. The catalog's install button opens Cloud. For a local install, append this path to your running workspace's **origin** (the scheme, host and port, without the workspace name):

   ```text
   /_chat?intent=install-package&packageName=sales-assistant&packageVersion=1.0.0
   ```

2. Choose **Review installation**, then **Install package** once. Wait for **Sales Assistant installed**. Open **Tables → Leads** and check that all three Drafts are blank.
3. For a read-only check, open Sales Assistant's chat and ask “As of December 20, 2026, who is overdue in Leads?” Kavya at Northstar was due on December 17.
4. To try a write, go to **Agents → Sales Assistant → Edit agent → Advanced settings**. Under **Access & data**, select **Leads** as the business table, add **Update rows** only, then choose **Add table access → Save data access**. This grants updates across Leads, not just Draft.
5. Under **Model & tools**, search **Find actions** for `Update rows`. Select **Update rows**, not the batch action. Choose **Save**, review the actions and choose **Save and activate**.
6. Choose **Open chat** rather than the editor's test chat. Select your model and send:

   > As of December 20, 2026, who is overdue for follow-up in Leads? Use the table. Propose saving a short follow-up in the overdue lead’s empty Draft field. Show the row update for my approval in chat before making any change. Do not send email.

7. Look for **Update a row in Leads → Needs approval**. Check that only Kavya's **Draft** changes from **Not set** and that the text mentions pricing for 25 seats. Dismiss an incorrect proposal. If correct, choose **Approve change** once. Check for **Applied**, reload Leads and compare the saved text with the proposal. The other rows and Notes should be unchanged.

Remove the update action and table update permission after the demo. This prompt explicitly asks for review. Other requests can write directly when updates are enabled.

### If the demo stalls

- **No space left on device or `53100`:** Check Docker Desktop's disk limit and `docker system df`. Host free space alone doesn't tell you how much space Docker has. Make room or expand Docker's allocation, then check `tulipfarm status`. Don't reset the workspace or delete volumes.
- **Installation stuck or connection lost:** Reopen the original installation chat. If it says **Installation complete**, check Leads. If it says **Blocked**, fix the reported problem and choose **Retry installation** on that card. Don't start a second install.
- **Slow response or no card:** A local Qwen response took about five and a half minutes on the 16 GB Mac. Check `ollama ps` and `tulipfarm logs worker`. A text suggestion isn't a review card. Check Leads and the existing chat before retrying, then verify both permissions and the selected model.

## Start with Docker Compose

[`compose.yaml`](compose.yaml) runs TulipFarm on one machine with Docker Compose 2.20
or later. Full guides live at [tulipfarm.ai/docs](https://tulipfarm.ai/docs/).

```sh
cp self-host/.env.example self-host/.env   # then fill in the values
cd self-host && docker compose up -d --build --wait
```

## Temporal

The stack runs Temporal (server, UI, and the schema and namespace jobs built from
[`infra/temporal/admin`](../infra/temporal/admin)) under the Compose profile
`temporal`. `.env.example` turns it on with `COMPOSE_PROFILES=temporal`.

To use your own Temporal server or Temporal Cloud instead, set in `self-host/.env`:

```sh
COMPOSE_PROFILES=                          # no bundled Temporal services
TEMPORAL_ADDRESS=temporal.example.com:7233
TEMPORAL_NAMESPACE=tulipfarm               # must already exist
TEMPORAL_UI_URL=                           # your Temporal UI URL, or empty to skip its health probe
```

The api, worker, and storage-worker then start without waiting for the bundled
namespace job. For Temporal Cloud, also set `TEMPORAL_TLS=true` and
`TEMPORAL_API_KEY` to a namespace-scoped key. All Temporal clients and both worker
connections use these settings. With both unset, local and self-hosted connections
keep their existing plaintext, unauthenticated behavior. `TEMPORAL_TLS=false`
explicitly disables TLS; other non-empty values are rejected.

`TEMPORAL_API_KEY_FILE` can read the key from a mounted file instead. The path is
inside each container; mount the file read-only into api, worker and storage-worker
using a Compose override. Do not set a direct value and a different file value.

## Public web

Agent page reads use [Huntsman](https://github.com/TulipFarm/huntsman) and web
search uses [SearXNG](https://docs.searxng.org/). Each is off unless its endpoint
is set: `HUNTSMAN_ENDPOINT` for `web.fetch` and links shared in chat,
`SEARXNG_ENDPOINT` for `web.search`.

`COMPOSE_PROFILES=public-web` runs both in this stack, and `.env.example` points
the endpoints at them (`http://huntsman:8080`, `http://searxng:8080`). Neither
publishes a port. `searxng/settings.yml` enables JSON output and turns off the
public-instance limiter. Without `SEARXNG_SECRET`, each start generates a new
SearXNG secret key.

With the CLI, run `tulipfarm web --profiles public-web`. It starts both services
and sets any endpoint you have not set yourself. `--profiles` replaces the saved
list, so name every profile you want, for example `public-web,render`.

To use your own services, leave `public-web` out of `COMPOSE_PROFILES` and set
the endpoints to their origins. Huntsman serves `POST /v1/scrape`; set
`HUNTSMAN_TOKEN` (or `HUNTSMAN_TOKEN_FILE`, mounted into api and worker) to the
token your Huntsman requires, sent as a bearer token. SearXNG must enable the
`json` format. Health probes Huntsman `GET /health` and SearXNG `GET /healthz`,
which neither scrape nor search, require 2xx and reject redirects.

Both services fetch from the public internet, so neither may reach your internal
network. Huntsman refuses private, loopback, link-local and metadata addresses
itself; on your own infrastructure, also give both egress to the public internet
only.

**Upgrading from Firecrawl.** `FIRECRAWL_ENDPOINT`, `FIRECRAWL_API_KEY` and
`FIRECRAWL_API_KEY_FILE` are removed. The api and worker stop at startup while any
is set, naming what replaces it.

The worker also fetches files directly,
without Huntsman: files linked in a chat message and `web.fetch` links that
serve a file. It needs egress from the worker to the public internet on port 443. Each fetch resolves the host to IPv4 only, refuses any private, loopback,
link-local or metadata address, connects only to the addresses it checked (so a
name cannot rebind between the check and the connection), follows at most 5
redirects with each hop checked again, sends no cookie, authorization or
referrer, and stops at 10 MiB or 25 seconds. HTML goes to Huntsman.
A linked file is kept as an attachment of its message and counts against
workspace file storage. Without `HUNTSMAN_ENDPOINT`, links are not fetched and
the model is told web access is off. Run `pnpm db workspace-rollout` so every
workspace has common migration `0014_conversation_links.sql`; a workspace
without it reads no links.

## Private API hosts

Agent API calls (`api.request`) and secret destinations reach public `https`
hosts only. To let agents call services on your own network, list them in
`API_CALL_PRIVATE_HOSTS`, set on both api and worker, as comma-separated
`host[:port][;http]` entries:

```sh
API_CALL_PRIVATE_HOSTS=billing.internal:8443,metrics.lan;http
```

- Names are exact and lower case. IP addresses, wildcards and upper case stop
  the api and worker at startup with an error naming the entry.
- Without a port, only the scheme's default port is allowed.
- `;http` also allows plain `http`; `https` always works.
- A listed name may resolve to any address, including loopback, so list only
  services every workspace on this server may reach.

A secret may name a listed host as a destination. Remove the host from the list
and that secret is no longer sent there. Responses from a private host, like
responses from calls that use a secret, are visible only to the member who ran
the agent.

## Keep

[Keep](https://github.com/TulipFarm/keep) stores each member's personal memory,
answers Knowledge search and recalls compacted chats. The `keep` service runs
the pinned Keep image on the stack's Postgres, in its own `keep` database and
login, with embeddings computed locally. It publishes no port. Setup creates
the database and writes `keep.env` with its URL and API token, and points the
API and worker at `http://keep:7357` with `KEEP_ENDPOINT` and `KEEP_TOKEN`.
Keep's local files live in the `keep-data` volume. Knowledge is sent to Keep in the
background; until Keep holds a document, search finds it through the local
search index.

To run Keep elsewhere, set `KEEP_ENDPOINT` and `KEEP_TOKEN` for the API and
worker to its origin and API token. Use HTTPS outside a private network.
Without `KEEP_ENDPOINT`, personal memory reports that it can't be reached, chats
aren't learned from, and Knowledge search uses the local search index. Nothing
from the memory of earlier releases moves to Keep: members start with empty
memory.

## Separate knowledge worker

By default one worker process runs every task queue. A large knowledge sync
parses many documents and can use all of that process's CPU, which delays chats,
scheduled jobs and the health check. To keep them apart, run the same worker
image twice: one with `TULIPFARM_WORKER_ROLE=core` and one with
`TULIPFARM_WORKER_ROLE=knowledge`. Both need the worker's environment. The
knowledge role needs isolated workspace storage, and its telemetry uses the
service name `tulipfarm-knowledge-worker`. Unset or `all` keeps one process.
The knowledge role serves every Knowledge workflow from one task queue,
`<TEMPORAL_TASK_QUEUE>-knowledge`.
Document parsers always run at the lowest CPU priority.

## Separate API jobs

By default the API also runs its scheduled background sweeps, which start chat
replies, workflows, knowledge syncs and other queued work. Sweeps that someone
waits on run every 2 seconds, recovery sweeps every 10 seconds, and knowledge
and recommendation syncs every 30 seconds. They
share the API's workspace-storage connections with requests. To keep them
apart, run the same API image twice: one with `TULIPFARM_API_ROLE=requests`,
which receives all traffic and starts no sweeps, and one with
`TULIPFARM_API_ROLE=jobs`, which runs them. Both need the API's environment,
and the jobs role's telemetry uses the service name `tulipfarm-api-jobs`.
The jobs API serves only `/v1/health/live` and needs no public traffic. Keep a
jobs API running: with only `requests`, queued and scheduled work is never
started. Unset or `all` keeps one process.

## Render worker

The render worker turns plans into documents: it draws their diagrams and prints
an A4 PDF with Chromium. It polls the `tulipfarm-render` task queue and needs only
Temporal and the files bucket, not the database. Its pages never reach the
network. Chromium runs without its own sandbox unless `CHROMIUM_SANDBOX=true`;
enable it where the container may create user namespaces. Without the render
worker, plan documents fail after 30 minutes and nothing else is affected.

## Health

The API health route is **`/v1/health`**, not `/health`. It returns 200 only when
configured dependencies respond, including an ordinary worker workflow.
`/v1/health/live` is a dependency-free liveness check. Set `TEMPORAL_UI_URL=`
to omit the Temporal UI check when using a service without a reachable UI.
`storageMaintenance` is checked only with `WORKSPACE_STORAGE_CAPABILITY=isolated-v1`;
unset, empty or `disabled` omits it.

## Managed Postgres

`pnpm self-host:setup --out /private/generated` also works outside Compose against
plain or managed Postgres, including RDS. Set `TULIPFARM_DATABASE_ADMIN_URL`
(or its `_FILE` form) to the master/admin URL and the
`TULIPFARM_OBJECT_STORAGE_*` settings shown by `pnpm self-host:setup --help`.
The admin needs authority to create roles and databases, grant role membership,
and install pgvector (`vector` >= 0.8.0). The server must provide that extension.
Setup creates roles, databases, extensions, migrations, restricted storage and
email logins, the Keep database and login, and the bucket. Outside Compose, run
Keep yourself with the `KEEP_POSTGRES_URL` and `KEEP_API_TOKEN` from the
generated `keep.env`. Keep the generated state and env files private;
reruns reuse the same keys and passwords. URL query parameters, including TLS,
are preserved in scoped login URLs.

This path does not use Azure CLI credentials. Database CLI operations also default
to `DATABASE_PROVIDER=postgres`; only explicit `DATABASE_PROVIDER=azure` enables
Azure server management. See [database operations](../apps/database/README.md).

## Upgrades

Setup applies application migrations on every start. Workspace storage has a
second stream, the common workspace migrations, that runs only after every
service is on the new release: older services refuse a workspace upgraded past
what they know. Until it runs, creating a workspace fails and existing
workspaces keep their old tables. After `docker compose up -d --build --wait`
finishes, run:

```sh
cd self-host && docker compose run --rm --entrypoint node setup \
  --env-file=/setup/storage-worker.env apps/database/src/cli.ts workspace-rollout --env local
```

It applies the stream to every ready workspace and is safe to rerun. Outside
Compose, run `pnpm db workspace-rollout --env local` with
`WORKSPACE_PROVISIONING_DATABASE_URL` set.

### Upgrade a CLI install

TulipFarm publishes a new application release every day that `main` has changes,
numbered by UTC date: `2026.1.31.1` is the first release of 31 January 2026. Each
release is a set of images plus the Compose, Caddy and SearXNG files that match
them. The first `tulipfarm web` installs the latest release, and later runs keep
it. To move to the latest release, run:

```sh
tulipfarm upgrade
tulipfarm status   # Health: healthy (200)
```

`upgrade` replaces `compose.yaml`, `Caddyfile` and `searxng/settings.yml` in
`~/.tulipfarm`, so do not keep your own changes in them. If the download fails,
your current release stays in place.

To stay on one release, add `TULIPFARM_IMAGE_TAG=2026.1.31.1` to
`~/.tulipfarm/.env` and run `tulipfarm upgrade`. Remove the line to follow the
latest release again. Going back to an older release is not supported once a newer
one has migrated your database.

From launcher 0.1.8, `upgrade` first updates the launcher the way it was
installed: the install script, apt (with `sudo`) or npm. The method is recorded as
`installedWith` in `~/.tulipfarm/config.json`. If the launcher can't be updated,
`upgrade` prints the command to run and still upgrades the application. Launchers
older than 0.1.8 don't update themselves, so rerun the install command at the top
of this page once. `tulipfarm --version` reports only the launcher.

Your data is in Docker volumes, not in `~/.tulipfarm`. If that folder is lost,
`tulipfarm web` from launcher 0.1.9 creates new settings and reconnects to the
data. Model keys and other values you added to `.env` need to be set again.

Docker keeps the images of earlier releases. After an upgrade,
`docker image prune -a` removes every image on the machine that no container uses.

`upgrade` keeps your data volumes and settings. An install started with
`--build-from-source` is rebuilt from your checkout instead of downloaded. After
the API is healthy, `upgrade` runs the workspace rollout above, so you do not run
it yourself. If the API does not become healthy or the rollout fails, `upgrade`
exits with an error. Fix the cause and run `tulipfarm upgrade` again; repeating
it is safe.

## Email transport

No email provider is required to start the API or worker. Leave `EMAIL_PROVIDER`,
`ACS_CONNECTION_STRING`, and `SMTP_HOST` unset to disable delivery. A generated
email database URL alone does not turn delivery on.

For any SMTP service, including Amazon SES SMTP, set `EMAIL_PROVIDER=smtp`,
`SMTP_HOST`, `SMTP_FROM_ADDRESS`, `SMTP_USER`, and `SMTP_PASSWORD` (or
`SMTP_PASSWORD_FILE` on the worker). Port 587 with `SMTP_SECURE=false` and
`SMTP_REQUIRE_TLS=true` uses STARTTLS; port 465 with `SMTP_SECURE=true` uses TLS
from the start. No ACS credentials are needed. The worker also needs its
restricted `EMAIL_DELIVERY_DATABASE_URL` and email encryption keys, which setup
generates. Set `EMAIL_PROVIDER=smtp` on the API as well so password reset email
is offered; keep the SMTP password only on the worker.

`tulipfarm promote` asks for the SMTP settings and saves them under these names.
`tulipfarm web`, `upgrade` and `promote` also move `SMTP_PASS` and `EMAIL_FROM`,
saved by older launchers, to `SMTP_PASSWORD` and `SMTP_FROM_ADDRESS`.

## Web app

The web image is built by Compose and calls the API on the same origin, so it needs
no API URL of its own. One optional build setting in `self-host/.env` changes it:
`TULIPFARM_SUPPORT_EMAIL` shows a support address on the Help page. Unset hides
the contact section. When a credit extension reports balances, the low-credit
banner and alert emails also tell admins to write to it for more credits.

Rebuild the web image after changing it: `docker compose up -d --build web`.

## Sign-in methods

`AUTH_METHODS` lists the sign-in methods to allow, separated by commas:

| Method       | Needs                                                      |
| ------------ | ---------------------------------------------------------- |
| `password`   | Nothing. Email and password.                               |
| `magic-link` | An email transport (SMTP or Azure Communication Services). |
| `google`     | `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.             |

Leave it unset to allow email links when an email transport is configured and
Google when its keys are set. Password sign-in is off unless listed. A listed method
whose credentials are missing stays off, and the api logs a warning at startup. The
login and sign-up pages show only the allowed methods, and say so when none is set up.
Restart the api after changing it: `docker compose up -d api`.

### Password sign-in

An instance without an email transport can use email and password sign-in: set
`AUTH_METHODS=password` (add `google` to keep Google) in `self-host/.env` and
restart the api. The login and sign-up pages then ask for a password.

- Anyone who can reach the instance can create an account, as with email links.
  Workspaces still join by invitation. Without email, invitations show a link to
  copy and send yourself.
- Passwords are 8 to 128 characters. Each client gets 10 password attempts a minute
  and each address 10 every 15 minutes, and Turnstile applies when it is configured.
- People change their password under **Account**, which signs out their other
  devices.
- With an email transport, **Forgot password?** emails a reset link. Without one,
  an administrator prints a one-time link that works for an hour:

  ```sh
  docker compose exec api node --env-file=/run/tulipfarm/api.env dist/auth-reset-password.js you@company.com
  ```

  From a source checkout, the same command is `pnpm auth:reset-password you@company.com`.

- People who signed up with an email link or Google have no password. They set one
  with a reset link. An email link sign-in proves the address, so it removes a
  password set by someone whose address was never confirmed.

## Image recognition

TulipFarm reads the text in images with a model whose catalog entry declares
`"imageInput": true`. It does this for images in Knowledge documents, in files
attached to chat, and in task inputs. The model is the image reader a workspace
admin picks in image settings, which defaults to the catalog's `document-vision`
role.

Recognitions are stored per workspace in `tf_knowledge_recognitions`, keyed by
image hash, model and prompt version. Changing the model or prompt reads images
again. Each row records the file it was read from. The Knowledge sweep deletes,
oldest first, rows older than a day whose file is no longer held by Files, a
live chat attachment or a Knowledge revision. Each image costs
Knowledge ingestion credits of the workspace. When credits run out, that image
is reported as not read and the rest of the file continues. If no model reads
images, or the admin turns recognition off, images are reported as unread
(`ocr-unavailable`).

## Telemetry

The api, worker, and storage-worker can export OpenTelemetry traces, metrics, and
logs over OTLP/HTTP (protobuf) to any backend: your own OpenTelemetry Collector,
Grafana Cloud, Honeycomb, New Relic, SigNoz, Jaeger, or a Datadog Agent. Export is
off unless `CLOUD_TELEMETRY_ENABLED=true`, and it runs only in the production
images. The running app sends nothing to TulipFarm.

The `tulipfarm` CLI, from 0.1.7, sends TulipFarm one event when it finishes a new
install and one after each successful `tulipfarm upgrade`: install or upgrade, the
date and time, and the operating system. Nothing else is in it. To turn this off,
set `TULIPFARM_TELEMETRY=0` or `DO_NOT_TRACK=1` in your shell or in
`~/.tulipfarm/.env`. Running Docker Compose without the CLI sends nothing.

Only reviewed data leaves the process: spans keep allowlisted attributes, drop
events, and keep links without their attributes; logs carry allowlisted fields, and
errors carry reviewed codes instead of messages. The same rules apply whatever the backend.

| Setting                                               | Purpose                                                                                                    |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `CLOUD_TELEMETRY_OTLP_ENDPOINT`                       | Base URL. `/v1/traces`, `/v1/metrics`, and `/v1/logs` are appended.                                        |
| `CLOUD_TELEMETRY_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` | Full URL for one signal, used as-is instead of the base URL.                                               |
| `CLOUD_TELEMETRY_OTLP_AUTHORIZATION`                  | Optional `Authorization` value, such as `Basic <base64>` or `Bearer <token>`.                              |
| `CLOUD_TELEMETRY_OTLP_HEADERS`                        | Optional headers as `name=value,name2=value2`, values percent-encoded, as in `OTEL_EXPORTER_OTLP_HEADERS`. |
| `CLOUD_TELEMETRY_{TRACES,METRICS,LOGS}_ENABLED`       | `false` stops one signal. All three are on by default.                                                     |
| `CLOUD_TELEMETRY_SAMPLE_RATIO`                        | Share of new traces to keep, `0` to `1`. Default `0.1`.                                                    |
| `CLOUD_TELEMETRY_JOB_SAMPLE_RATIO`                    | Share of new background `job.*` traces to keep, `0` to `1`. Default `0.01`.                                |
| `CLOUD_TELEMETRY_ENVIRONMENT`                         | `deployment.environment` and the `environment` metric label, such as `staging`. Default `production`.      |
| `CLOUD_TELEMETRY_OTLP_ALLOW_HTTP`                     | `true` allows plain `http` to a public host.                                                               |

Endpoints must use `https`. Plain `http` works without `CLOUD_TELEMETRY_OTLP_ALLOW_HTTP`
for `localhost`, private IP addresses, and single-label, `.local`, or `.internal`
host names, such as a collector in this stack. URLs must not contain credentials,
a query, or a fragment; put credentials in the authorization or header settings.
Both are secrets: they are never logged, and `CLOUD_TELEMETRY_OTLP_AUTHORIZATION_FILE`
and `CLOUD_TELEMETRY_OTLP_HEADERS_FILE` read them from files. Invalid settings stop
export and log `telemetry_configuration_invalid` with the setting name only; each
service logs `telemetry_export` with `outcome` `sent` once per signal when export works.

Standard `OTEL_*` variables do not turn export on or choose its endpoint or sampling,
so variables injected for other processes cannot redirect it. The OpenTelemetry
exporter itself still reads `OTEL_EXPORTER_OTLP_HEADERS` (added under the TulipFarm
headers), `OTEL_EXPORTER_OTLP_COMPRESSION`, and the `OTEL_EXPORTER_OTLP_CERTIFICATE`,
`_CLIENT_CERTIFICATE` and `_CLIENT_KEY` files for a private CA or mutual TLS.

Restart the services after changing these settings: `docker compose up -d api worker storage-worker`.

### Sampling

Sampling is decided once, when a trace starts, without a collector. Child spans
and the worker spans of a Temporal workflow follow their parent's decision.

- Chat replies are always kept. The send request that starts a reply is always
  sampled, and the reply continues its trace through the worker and model calls.
  A reply started by the background sweep gets its own `chat.turn` root, linked
  to the sweep span.
- Background `job.*` sweeps use `CLOUD_TELEMETRY_JOB_SAMPLE_RATIO`. Every run,
  sampled or not, still logs failures and counts runs and durations in metrics.
- Every other new trace uses `CLOUD_TELEMETRY_SAMPLE_RATIO`.

Each log line with a `trace_id` also has `trace_sampled` (`true` or `false`). Only
sampled trace ids exist in the trace backend.

### Find a chat reply's trace

Telemetry never carries chat or conversation ids. Each reply instead stores the
trace id of its latest attempt, and whether it was sampled, on its turn record.
An operator with the workspace provisioning credential looks it up from the chat URL:

```sh
WORKSPACE_PROVISIONING_DATABASE_URL=... \
  pnpm db chat-traces --env local --chat 'https://app.example.com/<workspace>/chat/<chat-id>'
```

It prints each turn's id, sequence, status, attempts, times, `traceId` and
`traceSampled`, never message content. Add `--workspace <id>` to skip searching
every ready workspace. Open `traceId` in your trace backend. A turn from before
this change, or one that has not started, has no trace id.

### OpenTelemetry Collector in this stack

Add the collector next to `compose.yaml` in `self-host/compose.override.yaml`,
which Compose reads automatically:

```yaml
services:
  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.140.0
    restart: unless-stopped
    volumes: ['./otel-collector.yaml:/etc/otelcol-contrib/config.yaml:ro']
```

Configure it in `self-host/otel-collector.yaml`, then forward to any backend from there:

```yaml
receivers:
  otlp:
    protocols:
      http: { endpoint: 0.0.0.0:4318 }
processors:
  batch: {}
exporters:
  otlphttp:
    endpoint: https://otlp.example.com # your backend
service:
  pipelines:
    traces: { receivers: [otlp], processors: [batch], exporters: [otlphttp] }
    metrics: { receivers: [otlp], processors: [batch], exporters: [otlphttp] }
    logs: { receivers: [otlp], processors: [batch], exporters: [otlphttp] }
```

```sh
CLOUD_TELEMETRY_ENABLED=true
CLOUD_TELEMETRY_OTLP_ENDPOINT=http://otel-collector:4318
```

A Datadog Agent with OTLP ingest over HTTP enabled works the same way:
`CLOUD_TELEMETRY_OTLP_ENDPOINT=http://datadog-agent:4318`.

### Honeycomb

```sh
CLOUD_TELEMETRY_ENABLED=true
CLOUD_TELEMETRY_OTLP_ENDPOINT=https://api.honeycomb.io   # https://api.eu1.honeycomb.io in the EU
CLOUD_TELEMETRY_OTLP_HEADERS=x-honeycomb-team=<ingest key>
```

Honeycomb stores metrics in a dataset; add `,x-honeycomb-dataset=tulipfarm-metrics`
or set `CLOUD_TELEMETRY_METRICS_ENABLED=false`.

### New Relic

```sh
CLOUD_TELEMETRY_ENABLED=true
CLOUD_TELEMETRY_OTLP_ENDPOINT=https://otlp.nr-data.net   # https://otlp.eu01.nr-data.net in the EU
CLOUD_TELEMETRY_OTLP_HEADERS=api-key=<license key>
```

### Grafana Cloud

```sh
CLOUD_TELEMETRY_ENABLED=true
CLOUD_TELEMETRY_OTLP_ENDPOINT=https://otlp-gateway-<zone>.grafana.net/otlp
CLOUD_TELEMETRY_OTLP_AUTHORIZATION='Basic <base64 of instance-id:token>'
```

## ChatGPT plan

Each workspace member can use their own ChatGPT Plus or Pro plan for their own
chats. In **Settings → Models**, a member selects **Continue with ChatGPT**,
approves TulipFarm in ChatGPT, and then sees the catalog's ChatGPT plan models
in their chat model menu. Those requests use the member's ChatGPT plan, not a
provider key or workspace credits. Other members, agents, automations, projects
and Slack can't use another member's plan. A ChatGPT plan model is never the
default, a role model or a fallback, so the catalog still needs at least one
provider key.

The Claude and GitHub Copilot plans work the same way.

Sign in with ChatGPT only redirects to `http://127.0.0.1:<port>/auth/callback`.
The api listens there, on port 1455 or another free port, and completes the
sign-in when the browser runs on the same machine as the api. In this Compose
stack, or on any remote server, the browser can't reach that address: the
ChatGPT tab ends on a page that can't be reached, and the member copies its full
address into the field on the settings card to finish connecting.

Limits:

- Plan usage counts against the member's ChatGPT limits, which ChatGPT shares
  across its apps. On Plus, that includes the 5-hour limit. When it runs out,
  the chat shows "Usage limit reached" with a link to ChatGPT's usage settings.
- Only TulipFarm's own tools work. Hosted OpenAI tools such as image
  generation, file search, code interpreter and computer use aren't available,
  and responses aren't stored by OpenAI.
- OpenAI currently allows plan usage for open-source and self-hosted
  deployments. A paid or remotely hosted service needs OpenAI's approval first.
