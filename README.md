# Skody adapter setup

Prepare an **Ubuntu Server 24.04 LTS VM with systemd** for the Skody JobBOSS
snapshot container. The Linux executable includes Bun and the application dependencies;
the customer host needs no Node or Bun installation or source checkout.

By default, setup inspects the installation and reports pending changes without
prompts or changes. Rerun with `--apply` to install missing packages, enable Docker and cron at boot, and create the
deployment files under `/opt/skody-adapter`. It configures pull-only ACR access and
verifies the first image pull when applying. Applying again preserves configuration and run data.
After those checks succeed, setup installs `/etc/cron.d/skody-adapter` to run every
20 minutes (`*/20 * * * *`) by default. Existing schedules are preserved; use
`--schedule "<cron expression>"` to change the timing explicitly.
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

## Prepare the VM

Use Ubuntu Server 24.04 LTS in Hyper-V on Windows Server. On the Windows host,
configure automatic VM startup and graceful shutdown:

```powershell
Set-VM -Name "SkodyAdapter" -AutomaticStartAction Start -AutomaticStopAction ShutDown
```

See [Hyper-V Set-VM](https://learn.microsoft.com/en-us/powershell/module/hyper-v/set-vm).
Keep the VM clock synchronized. Cron uses the VM's timezone; the ERP mapping
timezone describes source timestamps and can differ from the schedule timezone.
The VM supplies any required VPN route to the ERP and outbound HTTPS to Skody and
the registry. Setup enables Docker and cron at boot after checking prerequisites.

## Download and run

Download `adapter-skody-setup-linux-x64.tar.gz` and `SHA256SUMS` from
[GitHub Releases](https://github.com/Skody-AI/adapter-skody-setup/releases).
For the recommended x64 Ubuntu VM:

```sh
sha256sum --check SHA256SUMS
tar -xzf adapter-skody-setup-linux-x64.tar.gz
sudo ./adapter-skody-setup-linux-x64
# Review the report, then apply in a separate invocation:
sudo ./adapter-skody-setup-linux-x64 --apply
```

With `--apply`, setup asks for missing shop IANA timezone, SQL hostname, port, database, Windows
domain and username, SQL password, Skody integration API key, tenant URL, and
registry token username/password. Secret input is hidden. SQL encryption and
certificate verification are enabled by default.

Inspection checks installed packages, the service account and Docker group,
Docker/cron startup and active state, the installed cron entry, deployment files and permissions, configured
UID/GID, and whether the installed executable matches this release. It validates
configuration syntax but does not log in, pull images, contact SQL or Skody, inspect
previous executions, or activate a schedule. Missing inputs are listed without
prompting. `No local setup changes needed` describes installation state only;
registry access and Compose configuration are verified when applying.
Cron inspection checks the schedule syntax, launcher command, service user,
ownership, permissions, and final newline in `/etc/cron.d/skody-adapter`. Missing
or disabled entries are reported as pending changes. Schedule validation works
before cron is installed and makes no host changes. Five time fields support
numbers, month/weekday names, lists, ranges, and steps; standard `@daily`-style
nicknames are also accepted. Other system/user crontabs are not managed.

Skody supplies the tenant URL, integration API key, and a separate pull-only ACR
credential for this installation. The default image is
`skodypublicacr.azurecr.us/canonical/runner:stable`. The customer supplies the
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

For unattended setup, supply files for configuration, the integration key, and the
registry password. Keep the input files private; their contents include credentials.

```sh
sudo ./adapter-skody-setup-linux-x64 \
  --config ./adapter.config.json \
  --api-key-file ./integration-key \
  --skody-url https://customer.example.invalid \
  --registry-username customer-installation-token \
  --registry-password-file ./registry-password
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
| `.docker/config.json`          | Docker registry authentication, host only                          | skody-adapter, `0600` |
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

With `RUNNER_PULL_POLICY=always`, setup with `--apply` logs in and pulls before reporting success.
Each scheduled invocation pulls again while holding the deployment lock. A failed
pull or five-minute timeout records a startup failure and stops; cached images are
never used after a failed pull. With `never`, build or load the image yourself;
setup reports if it is missing.

Setup validates Compose configuration and enables the schedule after its checks
succeed. It does not contact the ERP or Skody API or launch an immediate run.
To verify a run before the next scheduled invocation:

```sh
sudo -u skody-adapter /opt/skody-adapter/run.sh
sudo ls -lt /opt/skody-adapter/data/runs/
```

The equivalent direct command is
`sudo -u skody-adapter /opt/skody-adapter/adapter-skody-setup run`. It reads the installed `.env`,
uses the existing lock across pull and execution, captures console output, and
writes/uploads launcher diagnostics as NDJSON. Success produces one brief completion
record with execution ID and duration; overlap produces one brief skip record.
Only failures include captured console output in the structured record. Raw output
remains in `console.log`. The command never prompts or installs packages.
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
sudo /opt/skody-adapter/adapter-skody-setup --schedule "*/20 * * * *"
sudo /opt/skody-adapter/adapter-skody-setup --schedule "*/20 * * * *" --apply
timedatectl
```

The default is every 20 minutes in the VM's timezone. Scheduling invokes the runner;
snapshot/delta selection is outside setup. Overlapping invocations skip
immediately. Verify the next scheduled execution after a VM reboot. Configure
Hyper-V VM automatic startup separately on the Windows host.
Valid customer timing, comments, and environment lines are preserved. Setup repairs
an old `root` job to use `skody-adapter`. Invalid schedules, duplicate jobs, and
unexpected commands stop setup for correction; supported commands are the installed
executable's `run` command and the existing `run.sh` wrapper. Syntax validation
does not guarantee a calendar expression will ever match (for example, February 31).
To pause scheduling, comment out the entry; inspection will report the missing active
job, and a subsequent `--apply` will enable the default schedule unless `--schedule` is supplied.

## Credentials and upgrades

Docker authentication persists in `/opt/skody-adapter/.docker/config.json` for
unattended cron runs. It is separate from `secrets/skody-api-key`, is never mounted
in the container, and must remain private. Docker's default storage is reversible
encoding, not encryption. Remove the input password file after secure handoff.
Reruns reuse installed Docker credentials. To rotate, obtain a replacement from
Skody and rerun setup with `--registry-username` and `--registry-password-file`, then add `--apply`;
only Docker authentication changes. Verify setup's pull before Skody revokes the old password.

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
to authenticate and check availability each run. Images are retained; check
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
checks schedule validation and that inspection never installs the proposed schedule.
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
`--version` reports the Git commit SHA, commit date, and build date; no manual release version is needed.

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
