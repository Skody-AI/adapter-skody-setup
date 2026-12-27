# Skody adapter setup

Install and schedule a Skody ERP adapter on **Ubuntu Server 24.04 LTS (x64) with systemd**.
The executable is self-contained; no Node, Bun, or source checkout is required.

## Installation

Have your facility timezone, ERP connection details and credentials, Skody tenant URL,
and integration API key ready. The VM needs network access to the ERP, Skody, and the image registry.

1. Paste this into the Ubuntu terminal. It installs the download prerequisites, fetches the
   [latest published release](https://github.com/Skody-AI/adapter-skody-setup/releases/latest),
   verifies its checksum, and prints its version:

   ```sh
   sudo apt-get update &&
   sudo apt-get install --yes ca-certificates curl &&
   mkdir -p skody-setup-download &&
   cd skody-setup-download &&
   curl -fLO https://github.com/Skody-AI/adapter-skody-setup/releases/latest/download/adapter-skody-setup-linux-x64.tar.gz &&
   curl -fLO https://github.com/Skody-AI/adapter-skody-setup/releases/latest/download/SHA256SUMS &&
   sha256sum --check SHA256SUMS &&
   tar -xzf adapter-skody-setup-linux-x64.tar.gz &&
   ./adapter-skody-setup-linux-x64 --version
   ```

   Each step stops if the previous one fails. These URLs always select the latest
   published release; no GitHub account or browser is needed.

   Before continuing, check that `./adapter-skody-setup-linux-x64 --help` lists
   `--apply`. If it does not, request an updated release from Skody.

2. Inspect the host from the same terminal:

   ```sh
   sudo ./adapter-skody-setup-linux-x64
   ```

3. Review the report, then install:

   ```sh
   sudo ./adapter-skody-setup-linux-x64 --apply
   ```

Setup prompts for missing settings, installs Docker/Compose and cron, and checks
ERP and Skody access before enabling the schedules. Look for **Runner health check
passed** and **Setup complete**. Installation does not start a snapshot.

Details: [VM preparation](#prepare-the-vm) · [Configuration](#download-and-run) ·
[Scheduling](#first-snapshot-and-scheduling) · [Upgrades](#credentials-and-upgrades).

## How setup works

The current runner supports JobBOSS.

By default, setup inspects the installation and reports pending changes without
prompts or changes. Rerun with `--apply` to install missing packages, set the VM timezone from
the shop's `IANA_TIMEZONE`, enable Docker and cron at boot, and create the
deployment files under `/opt/skody-adapter`. It verifies the first image pull and runs
the container's health check when applying;
the default public runner image needs no registry credentials. Applying again preserves configuration and run data.
After those checks succeed, setup installs `/etc/cron.d/skody-adapter` with a daily
snapshot at 01:00 (`0 1 * * *`) in the shop's timezone. A separate delta entry defaults
to minutes 5, 25, and 45 (`5,25,45 * * * *`), keeping a 20-minute interval without
starting at the same time as the 01:00 snapshot. Each delta invocation checks Skody's
`deltaEnabled` flag and records a successful skip while it is false, without reading ERP data.
Existing snapshot cron expressions are preserved. Use `--snapshot-schedule "<cron expression>"`
to change it; `--schedule` remains an alias. `--delta-schedule` changes only the delta entry.
Setup also installs its executable at `/opt/skody-adapter/adapter-skody-setup`.
Its TypeScript `run` command owns the host launcher; `run.sh` only invokes it.
Inspection uses root to read private configuration; applying uses root to provision the host.
Setup creates a non-login `skody-adapter` service
account in the `docker` group. Cron runs the launcher as that account, and Compose
uses its numeric UID/GID for the container. Logs and artifacts have one owner,
so routine runs need no ownership changes. Docker group membership grants
[root-equivalent Docker access](https://docs.docker.com/engine/install/linux-postinstall/#manage-docker-as-a-non-root-user).
This repository owns all host deployment templates and instructions. Canonical
owns the runner image and its configuration contract.

Setup ends with a colored summary of all managed files and directories, including
the active cron file and optional Docker credentials. It reports missing, invalid,
unusable or unreadable files, differing templates, permission repairs, and whether
the runner health check passed, failed, or was not run. The summary also appears
after failure and identifies the files to edit without printing their contents.
Colors use `chalk` from `zx` and follow terminal support; redirected output stays
plain unless color is explicitly forced.
Startup shows the setup version as `sha-<12-character-commit>` and the commit date.
Numbered phase headings distinguish configuration, host inspection, package installation,
deployment preparation, image verification, the health check, and scheduling.
Inspection runs only the first two phases. Paths, images, timezones and schedules
are highlighted; failures identify the phase where setup stopped.

## Prepare the VM

Use Ubuntu Server 24.04 LTS in Hyper-V on Windows Server. On the Windows host,
configure automatic VM startup and graceful shutdown:

```powershell
Set-VM -Name "SkodyAdapter" -AutomaticStartAction Start -AutomaticStopAction ShutDown
```

See [Hyper-V Set-VM](https://learn.microsoft.com/en-us/powershell/module/hyper-v/set-vm).
Keep the VM clock synchronized. A fresh Ubuntu Server VM usually uses UTC; Hyper-V
clock synchronization does not copy the Windows host's timezone. Setup uses the
shop's `IANA_TIMEZONE` from the imported JSON or an explicit prompt to configure the
VM timezone on `--apply`. Inspection shows the current and target zones first.
This is a VM-wide setting and changes scheduling for every cron job on the VM.
Cron then uses shop-local time and the zone's daylight-saving rules, without manual
UTC conversions. The runner also requires the bundled mapping timezone to agree
with the shop configuration.
The VM supplies any required VPN route to the ERP and outbound HTTPS to Skody and
the registry. Setup enables Docker and cron at boot after checking prerequisites.

## Download and run

For the basic commands, start with [Installation](#installation).
The details below cover configuration, inspection, and unattended setup.

With `--apply`, setup asks for missing shop IANA timezone (with no inherited VM default), SQL hostname, port, database, Windows
domain and username, SQL password, Skody integration API key, and tenant URL.
Custom private registries also prompt for a registry username/password. Secret input is hidden. SQL encryption and
certificate verification are enabled by default.

The timezone prompt offers eight common US choices: Eastern, Central, Mountain,
Pacific, Phoenix, Anchorage, Adak, and Honolulu. Enter a menu number or type any
supported [IANA timezone name](https://data.iana.org/time-zones/tzdb/zone1970.tab),
such as `Europe/London`. Blank or invalid entries repeat the timezone prompt before
asking for SQL credentials. No timezone is selected by default. Imported JSON is
validated directly; an invalid file stops setup without prompting for replacements.

Inspection checks installed packages, the VM timezone against the shop configuration, the service account and Docker group,
Docker/cron startup and active state, the installed cron entry, deployment files and permissions, configured
UID/GID, and whether the installed executable matches this release. It validates
configuration syntax but does not log in, pull images, contact the ERP or Skody, inspect
previous executions, or activate a schedule. Missing inputs are listed without
prompting. `No local setup changes needed` describes installation state only;
registry access and Compose configuration are verified when applying.
Cron inspection checks the schedule syntax, launcher command, service user,
ownership, permissions, and final newline in `/etc/cron.d/skody-adapter`. Missing
or disabled entries are reported as pending changes. Schedule validation works
before cron is installed and makes no host changes. Five time fields support
numbers, month/weekday names, lists, ranges, and steps; standard `@daily`-style
nicknames are also accepted. Other system/user crontabs are not managed.

Skody supplies the tenant URL and integration API key. The default image is
`skodypublicacr.azurecr.us/canonical/runner:stable` and can be pulled anonymously.
No registry account, token, or password is needed for that image. The customer supplies the
ERP credentials and connectivity. Establish any required VPN on the VM before
running snapshots; setup does not configure Hyper-V, networking, or VPN access.

To import an existing tenant JSON configuration instead of entering SQL settings:

```sh
sudo ./adapter-skody-setup-linux-x64 \
  --config ./adapter.config.json \
  --skody-url https://customer.example.invalid
# Rerun the same command with --apply after reviewing the report.
```

The JSON uses the same `version`, `IANA_TIMEZONE`, and `ERP_CONNECTION` structure
as the runner. Other sections, including `VPN`, are preserved. See
[the example](templates/adapter.config.example.json). Existing VPN settings are
not interpreted by setup or the runner.

For unattended setup, supply files for configuration and the integration key.
Keep the input files private; their contents include credentials.

```sh
sudo ./adapter-skody-setup-linux-x64 \
  --config ./adapter.config.json \
  --api-key-file ./integration-key \
  --skody-url https://customer.example.invalid
# Rerun the same command with --apply to install.
```

`--apply` authorizes package installation, service-account provisioning, service activation, file
creation, the first image pull, and enabling the reviewed cron schedule. There is no additional confirmation flag or prompt.
For unattended use, supply every required input; missing inputs fail without a terminal.
Credentials are read from prompts or files, never
passed as command arguments or printed in the setup summary.

For development with a built or loaded image, add
`--image skody-canonical-runner:local --pull-policy never` and omit the registry
credential options. `always` is the default; published images currently require x64.

## Installed files

| File or directory              | Purpose                                                            | Owner and mode        |
| ------------------------------ | ------------------------------------------------------------------ | --------------------- |
| `.env`                         | Image, pull policy, Skody URL, timeout, retention, runtime UID/GID | skody-adapter, `0600` |
| `config/adapter.config.json`   | ERP connection, credentials, timezone                              | skody-adapter, `0600` |
| `secrets/skody-api-key`        | Supplied integration key only                                      | skody-adapter, `0600` |
| `compose.yaml`, `cron.example` | Container settings and an inactive schedule example                | root, `0644`          |
| `run.sh`                       | Compatibility wrapper for the run command                          | root, `0755`          |
| `adapter-skody-setup`          | Installed executable, including Bun and launcher                   | root, `0755`          |
| `config/`, `secrets/`, `data/` | Private configuration and persistent run data                      | skody-adapter, `0700` |
| `.docker/`                     | Deployment-specific Docker client settings                         | skody-adapter, `0700` |
| `.docker/config.json`          | Optional Docker client settings and private-registry credentials   | skody-adapter, `0600` |
| `run.lock`                     | Shared setup/launcher lock                                         | skody-adapter, `0600` |

The active schedule is `/etc/cron.d/skody-adapter`, owned by root with mode `0644`.
`cron.example` remains a reference; setup reads the active file when preserving timing.

The deployment directory and executable remain root-owned. Setup records the
service account's allocated `RUNNER_UID` and `RUNNER_GID` in `.env`; these are
managed by setup and need no manual editing. The container runs with those IDs.
Configuration and secrets are mounted
read-only. Mapping is bundled inside the adapter image; there is no host mapping
file. Each execution's logs and artifacts remain together under
`data/runs/<executionId>/`, with cleanup handled by the runner.

On `--apply` reruns, setup creates missing files and repairs their permissions, including
ownership of existing run data. It keeps
existing config, credentials, and schedules. Differing Compose/launcher files
require the explicit upgrade below. Supplying a different config, key, URL, image,
or pull policy stops setup instead of silently
replacing that setting. Edit the installed file explicitly when changing it;
the next execution reads it again. Setup is for provisioning, not upgrading an
existing deployment's templates. Run one setup process at a time.
The installed executable is replaced atomically by the setup release being run;
an active invocation keeps its original executable.

## First snapshot and scheduling

With `RUNNER_PULL_POLICY=always`, setup with `--apply` pulls before reporting success.
The public runner image needs no login; custom private registries use supplied or saved credentials.
Each scheduled invocation pulls again while holding the deployment lock. A failed
pull or five-minute timeout records a startup failure and stops; cached images are
never used after a failed pull. With `never`, build or load the image yourself;
setup fails if it is missing.

Setup validates Compose configuration and runs the installed image with `--check`
as the service account, using the same mounts and settings as scheduled runs.
The check validates configuration, integration key format, bundled mapping,
writable storage, ERP access, and authenticated access to Skody's
`/api/integrations/canonical/v1/config`. For the current JobBOSS runner, the ERP
check connects to the configured SQL database and executes `SELECT 1`.
It prints each result. The runner allows up to 60 seconds (less if its configured
execution deadline is lower); setup also bounds startup and the check with a
90-second outer timeout. No ERP records are extracted, no data or diagnostics are
uploaded, and existing run history is preserved. A private storage probe is
created and removed.

Only after a successful check does setup set the timezone and install the proposed
schedule. A failed check exits unsuccessfully and leaves any existing schedule
unchanged; correct the reported issue and rerun `--apply`.
The check confirms connection and authentication, but does not verify access to
every ERP table or snapshot publication. Setup does not launch a snapshot.
To repeat only the health check using the installed image:

```sh
cd /opt/skody-adapter
sudo -u skody-adapter env DOCKER_CONFIG=/opt/skody-adapter/.docker \
  flock --exclusive --nonblock run.lock timeout --kill-after=30s 90s \
  docker compose --env-file .env --file compose.yaml \
  run --rm --no-deps --pull never -T adapter --check
```

To verify a full snapshot before the next scheduled invocation:

```sh
sudo -u skody-adapter /opt/skody-adapter/run.sh --mode snapshot
sudo ls -lt /opt/skody-adapter/data/runs/
```

The equivalent direct command is
`sudo -u skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode snapshot`. It reads the installed `.env`,
uses the existing lock across pull and execution, captures console output, and
writes/uploads launcher diagnostics as NDJSON. Success produces one brief completion
record with execution ID and duration; overlap produces one brief skip record.
Only failures include captured console output in the structured record. Raw output
remains in `console.log`, without terminal color codes. Manual runs also stream output
to the terminal; cron keeps runner output in the log files. Setup health checks and manual
runs enable runner colors on terminals, accept `FORCE_COLOR=0` through `3`, and honor
`NO_COLOR` as an explicit opt-out. Pass these variables after `sudo` when needed,
for example `sudo NO_COLOR=1 ./adapter-skody-setup-linux-x64 --apply`.
The command never prompts or installs packages.
`run --directory /path/to/deployment` selects another deployment directory.
The launcher reads literal dotenv assignments; exported settings take precedence except
the runtime UID/GID, which always match the launcher. Running the launcher as root
is rejected before creating files; use the service account for manual runs too.
Normal container diagnostics and run-folder cleanup remain in the container.
The launcher's completion record does not replace the runner's snapshot outcome.

A real run publishes data to the configured tenant. Check that execution's
`console.log`, `diagnostics.ndjson`, and `status.json`. To inspect or change the
schedule, use the same inspect/apply flow:

```sh
sudo /opt/skody-adapter/adapter-skody-setup --snapshot-schedule "0 1 * * *" --delta-schedule "5,25,45 * * * *"
sudo /opt/skody-adapter/adapter-skody-setup --snapshot-schedule "0 1 * * *" --delta-schedule "5,25,45 * * * *" --apply
timedatectl
```

The schedule selects the operation by passing `--mode`; no API call chooses the mode.
Setup applies the shop timezone before installing the cron entries. If setting the
timezone fails, setup stops without installing or enabling the proposed schedule.
The installed cron file has two active entries:

```cron
0 1 * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode snapshot
# Delta execution is controlled by Skody's deltaEnabled flag.
5,25,45 * * * * skody-adapter /opt/skody-adapter/adapter-skody-setup run --mode delta
```

Omitting `--mode` still runs a snapshot. A delta invocation pulls and starts the same
container, then calls `GET /api/integrations/canonical/v1/config` with the integration
API key. The server currently returns `{"deltaEnabled":false}` for every tenant.
The container records `execution.skipped` with reason `delta_disabled` and exits `0`.
Unavailable or invalid responses fail the run; they never trigger a snapshot.
A future `true` response also fails with this image until delta processing is implemented.
`IANA_TIMEZONE` stays in local `adapter.config.json`; the API only returns the delta flag.
Both modes share the deployment, data directories, and overlap locks. Overlapping
invocations skip immediately. Delta's server-owned checkpoint and ingestion API are
separate follow-up work.
Verify the next scheduled execution after a VM reboot. Configure Hyper-V VM automatic
startup separately on the Windows host.
Valid customer cron expressions, comments, and environment lines are preserved. Setup repairs
an old `root` job to use `skody-adapter` and adds `--mode snapshot` to legacy entries.
An existing twenty-minute schedule remains twenty-minute snapshots until explicitly changed.
Invalid schedules, duplicate entries for one mode, and
unexpected commands stop setup for correction; supported commands are the installed
executable's `run` command and the existing `run.sh` wrapper. Syntax validation
does not guarantee a calendar expression will ever match (for example, February 31).
To pause snapshots, comment out their entry; inspection will report the missing active
job, and a subsequent `--apply` will enable the daily default unless a snapshot schedule is supplied.

## Credentials and upgrades

Deploy the server's `/config` endpoint first, then release the runner image with
`--check` support and the delta flag check, then upgrade setup. Older servers/images
cannot perform this check: setup stops before installing the proposed schedule.
Setup upgrades preserve the installed image reference and existing snapshot cron expression.
Applying enables a previously commented delta entry, preserving its schedule, so the
container can check the server flag. The server currently keeps delta processing disabled.
Applying a timezone correction changes that expression's UTC execution time to match
the shop's local time. Review the reported timezone change before applying an upgrade.

For the public runner registry, `--apply` removes previously saved Docker login credentials
before pulling anonymously. Omit the registry credential flags when upgrading an old installation.
Expired credentials can otherwise interfere with anonymous access. The Skody integration API key
is still required for tenant access and remains in `secrets/skody-api-key`.

For a custom private registry, supply `--registry-username` and `--registry-password-file`.
Docker authentication persists in `/opt/skody-adapter/.docker/config.json` for unattended cron runs.
The file is never mounted in the container and remains private. Reruns reuse installed private-registry
credentials; supplying replacement credentials updates Docker authentication after `--apply`.

For an existing deployment, stop `cron.service` temporarily and wait for the active run
(this pauses other cron jobs on this VM too). Keep the installed cron entry so setup
can preserve its timing.
Back up `run.sh`, `compose.yaml`, and `.env` in a root-only directory. Replace
`run.sh` and `compose.yaml` with this release's [templates](templates/), retaining
root ownership and modes `0755` and `0644`. Edit `.env` to set the supplied ACR
image and `RUNNER_PULL_POLICY=always` (or `never` for local development).
Keep `config/`, `secrets/`, and `data/`. Inspect with this standalone setup release, then rerun with `--apply` to
install the executable, create the service account, and transfer ownership of
configuration, credentials, the host lock, and existing run data. Setup updates
only `RUNNER_UID`/`RUNNER_GID` in the existing `.env` and preserves customer settings.
Setup repairs `/etc/cron.d/skody-adapter` to use `skody-adapter`, preserves its timing,
and enables cron as part of `--apply`. Verify a snapshot with
`sudo -u skody-adapter /opt/skody-adapter/run.sh`. Entries in other cron files or user
crontabs must be migrated manually; old entries running as root will fail with instructions.
Setup refuses stale or customized
launcher/Compose templates so it cannot report success while pulling remains disabled.

`stable` changes only through a Skody-approved PROD promotion from canonical's
[release workflows](https://github.com/Skody-AI/canonical/blob/master/runner/README.release.md).
Partners test DEV images by passing `--image skodypublicdevacr.azurecr.us/canonical/runner:sha-<12>`
and `--pull-policy always` to setup, with separate DEV pull credentials. Existing
installations must explicitly change `ADAPTER_IMAGE` and `RUNNER_PULL_POLICY` in
`.env` before inspecting and applying setup. DEV has no moving tag.

To pin or roll back one deployment,
edit `.env` to use a supplied `sha-<12>` image tag. Keep `RUNNER_PULL_POLICY=always`
to check availability each run. Images are retained; check
`docker system df` and remove unused versions deliberately.

## Docker installation

Fresh hosts use [Docker's official Ubuntu APT instructions](https://docs.docker.com/engine/install/ubuntu/),
including its signed repository and Compose plugin. Existing working Engine and
Compose installations are reused. Ubuntu's `docker.io` uses Ubuntu's
`docker-compose-v2` package when Compose is missing. Other conflicting or unknown
runtime installations require operator resolution; setup never removes them.

The launcher uses `flock` from `util-linux`, GNU `timeout` (Ubuntu's coreutils),
and the executable's embedded Bun runtime. Setup also installs `curl`, `cron`,
and CA certificates. `jq` is no longer required.
Installation needs access to Ubuntu package repositories and, when installing
Docker CE, `download.docker.com`. The deployment uses the local system Docker
daemon, not Docker Desktop or a remote Docker context. Allow outbound HTTPS to the
ACR login server and the Azure Government blob layer endpoints supplied by Skody,
as well as the tenant API. A registry hostname alone is insufficient for image downloads.

## Develop and release

Development takes place in `proto-skody/adapter-skody-setup/`, next to
`canonical-schema/`. Like canonical, the directory is embedded using
git-subrepo 0.4.9. It remains ordinary tracked files, so normal monorepo clones
already contain the installer and CI tests the checked-out content.

Setup keeps local copies of the logging helpers in [src/logging.ts](src/logging.ts)
and bundles them into the executable. It builds independently in the public
[`Skody-AI/adapter-skody-setup`](https://github.com/Skody-AI/adapter-skody-setup)
repository.
The source stays TypeScript/ESM. esbuild bundles the code and templates, then
[Bun compiles the ES module into a standalone executable](https://bun.sh/docs/compiler/executables).
Node and npm remain development/test tools; Bun supplies the embedded runtime.

With Node 22.18 or newer, run from `adapter-skody-setup/` (or the standalone repository root):

```sh
npm ci
npm test
node src/cli.ts --help
```

Host provisioning requires the standalone executable so setup can install its
embedded runtime. For launcher development, use
`node src/cli.ts run --directory /path/to/test-deployment` with a test configuration.

Tests are TypeScript and simulate package/service commands. They write fixtures
only under `.agent/temp/`; they do not install Docker or change host services.
The separate integration test exercises real package/service commands inside a
fresh Ubuntu 24.04 container. It checks that inspection leaves a fresh host untouched,
then installs Docker and Compose using the packaged
installer, checks private file ownership, runs a fixture adapter through Compose,
checks overlap and failure diagnostics, migrates old files and root cron entries, and verifies services
and an actual setup-configured cron invocation after restarting the container. It also
checks schedule validation, shop timezone configuration and reboot persistence,
and that inspection never changes the timezone or installs the proposed schedule.
The fixture checks shared-file cleanup permissions;
canonical's actual ERP extraction and retention rules remain covered in canonical.

Build on Linux with Node 22.18 or newer and the current stable Bun release on `PATH`:

```sh
npm run build:exe
SETUP_TEST_EXE="$PWD/dist/adapter-skody-setup-linux-x64" node --test test/cli.test.ts test/launcher-cli.test.ts
npm run test:integration
```

The build downloads Bun's license notice from the matching release tag on GitHub.
Bun's automatic loading of `.env`, `bunfig.toml`, `tsconfig.json`, and `package.json`
is disabled in the executable; the launcher explicitly reads its deployment configuration.

The integration test requires a local Linux Docker Engine and internet access to
Ubuntu/Docker package repositories and Docker Hub. It first checks the executable
on unmodified `ubuntu:24.04`, before installing any packages. It then adds systemd and boots a **privileged**
container with a private cgroup namespace and its own Docker daemon. It mounts no
host socket, directories, or credentials. Privileged containers share the host
kernel; run this on a development machine or disposable CI runner. The test removes
its container and image and keeps diagnostic artifacts under `.agent/temp/integration/`.
It uses local fixture images and dummy credentials; ACR authentication, customer
ERP connectivity, and Hyper-V VM reboot remain deployment acceptance checks.

The output targets the build host's architecture. CI builds and tests Linux x64
on Ubuntu 24.04. A release includes the executable, README, project license,
third-party notices, Bun license notice, and archive checksum. The bundled ESM source
(`adapter-skody-setup.mjs`) is included for recompiling with a modified Bun runtime;
use the compiler flags in [build-exe.ts](scripts/build-exe.ts), including `BUILD_STANDALONE=true`.
`BUN_LICENSE.md` identifies the embedded Bun version and links its source and rebuild instructions.
`--version` reports one JSON record with the full Git commit SHA, commit date, build
date, and a `dirty` flag; no manual release version is needed. Other invocations
print the SHA and commit date at startup. Builds with local changes are marked
`(local changes)` so they can be distinguished from the committed version.
The build reads Git automatically. For builds from a source archive or inside a
container without `.git`, provide both `SOURCE_REVISION` (full SHA) and
`GIT_COMMIT_DATE` (ISO timestamp), plus `SOURCE_DIRTY=true` for modified source.
These values are embedded at build time. Builds without Git or explicit metadata
report `uncommitted` with an unavailable commit date.

The monorepo's Adapter Setup CI workflow runs when setup source, build scripts,
templates, tests, dependencies, TypeScript configuration, or either setup workflow
changes. Documentation-only, subrepo metadata, and unrelated monorepo changes skip
it. It checks out only this directory to verify that setup builds without canonical,
then checks formatting, TypeScript tests, the standalone executable, and the
fresh-Ubuntu integration test. The public release workflow always runs the same
integration test before publishing. CI does not publish a release.

After monorepo CI passes and reviewed changes reach `master`, synchronize from a
clean, current monorepo `master` using the same installed git-subrepo tool as canonical:

```sh
git subrepo push adapter-skody-setup
```

This updates the public repository and records synchronization metadata in
`adapter-skody-setup/.gitrepo`. Include that metadata commit in the monorepo's
normal review process; its `parent` must remain an ancestor after merging.
Reconcile upstream changes through a monorepo PR before pushing; do not force-push
over them. Development and routine CI remain in the monorepo.

After synchronization, manually run **Publish Linux setup** on `master` in the
public repository. It rebuilds and tests the synchronized commit, then publishes
the executable as a `sha-<full-commit>` GitHub Release using its normal `GITHUB_TOKEN`.
Merging monorepo changes alone does not update the downloadable installer;
synchronize and publish before directing partners to it.

Edit deployment templates directly in [templates/](templates/); they are embedded
at build time. New cron examples invoke the executable directly, while `run.sh`
keeps existing cron entries working. Maintain the logging helpers as ordinary
TypeScript in this repository; no logging generation or synchronization step is needed.
Builds bundle third-party license texts;
`licenses/zx-8.8.0.txt` retains the notices for dependencies embedded inside zx.

## License

[MIT](LICENSE). Bundled dependencies retain their licenses.
