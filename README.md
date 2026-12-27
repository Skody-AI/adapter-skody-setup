# Skody adapter setup

Install and schedule a Skody ERP adapter on **Ubuntu Server 24.04 LTS (x64) with systemd**.
The executable is self-contained; no Node, Bun, or source checkout is required.

## Installation

Choose a short instance name (for example, `tenant-a`). Have your facility timezone, ERP connection details and credentials, Skody tenant URL,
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
   `--instance`. If it does not, request an updated release from Skody.

2. Inspect a named instance from the same terminal (or omit `--instance` for the interactive selector):

   ```sh
   sudo ./adapter-skody-setup-linux-x64 --instance tenant-a
   ```

3. Review the report, then install:

   ```sh
   sudo ./adapter-skody-setup-linux-x64 --instance tenant-a --apply
   ```

Setup prompts for missing settings, installs Docker/Compose and cron, and checks
ERP and Skody access before enabling the schedules. Look for **Runner health check
passed** and **Setup complete**. Installation does not start a snapshot.

## Named instances

Each instance connects one ERP database to one Skody tenant. To integrate another
database or tenant, run setup with another name:

```sh
sudo ./adapter-skody-setup-linux-x64 --instance tenant-b --apply
```

Without `--instance`, interactive setup asks for a name on the first run. Later
runs offer existing instances or **Add new instance**. Unattended setup always
requires `--instance`; it never guesses which tenant to configure. Names contain
1–18 lowercase letters, digits or hyphens and start with a letter. They are stable
local identifiers, independent of the tenant URL.

Instance `tenant-a` owns these resources:

| Resource                             | Location or identity                    |
| ------------------------------------ | --------------------------------------- |
| Deployment                           | `/opt/skody-adapter/instances/tenant-a` |
| Service account and Compose project  | `skody-adapter-tenant-a`                |
| Tenant URL, image, runtime settings  | `.env` inside the deployment            |
| ERP connection and facility timezone | `config/adapter.config.json`            |
| Skody integration key                | `secrets/skody-api-key`                 |
| Logs and snapshot artifacts          | `data/`                                 |
| Overlap lock                         | `run.lock`                              |
| Schedule settings                    | `schedule.json`                         |
| Cron dispatch                        | `/etc/cron.d/skody-adapter-tenant-a`    |

Docker and image layers are shared. Each instance has its own account, configuration,
credentials, Docker client settings, locks and data. Different instances can run
concurrently. The service accounts have Docker group membership, which grants
[root-equivalent Docker access](https://docs.docker.com/engine/install/linux-postinstall/#manage-docker-as-a-non-root-user);
these instances are operational separation on a trusted host, not a security boundary
between mutually untrusted administrators.

Setup does not migrate old unnamed development installations. Remove or disable
their schedules explicitly before replacing them with named instances.

## Configuration and checks

The current runner supports JobBOSS. For unattended installation, supply private
files and the target tenant explicitly:

```sh
sudo ./adapter-skody-setup-linux-x64 --instance tenant-a --apply \
  --config ./adapter.config.json \
  --api-key-file ./skody-api-key \
  --skody-url https://your-tenant.example.com
```

Use [the configuration example](templates/adapter.config.example.json) as a reference.
Each config contains one `ERP_CONNECTION` and its facility's `IANA_TIMEZONE`.
Keep input files private. Setup preserves existing configuration and credentials;
to change them, edit the indicated instance files and rerun setup with its name.
Passing conflicting replacement settings stops setup instead of overwriting them.

Inspection reads private files as root and reports pending changes. Only `--apply`
installs packages, enables Docker/cron, creates the account and files, verifies the
image, and runs the runner's health check. The check validates configuration,
storage, ERP access and Skody access without extracting or publishing a snapshot.
Setup enables this instance's schedules only after the check passes.

Every invocation prints the Git SHA and commit date (except quiet scheduled checks).
Numbered phases and a colored summary show all managed files, permission problems,
and the health-check result. Secrets are not printed. Fix the reported files and
rerun `--instance tenant-a --apply`; setup does not guess ERP credentials or repair
customer connection settings automatically.

## Scheduling and manual runs

The default snapshot schedule is `0 1 * * *` (01:00 daily). Delta invocations default
to `5,25,45 * * * *`. Both use the selected instance's facility timezone; setup
never changes the host timezone. Configure schedules independently:

```sh
sudo ./adapter-skody-setup-linux-x64 --instance tenant-a --apply \
  --snapshot-schedule "15 2 * * *" --delta-schedule "5,25,45 * * * *"
```

Omitted schedules preserve installed timing; `--schedule` is an alias for
`--snapshot-schedule`. Five-field cron expressions, names, lists, ranges, steps and
standard nicknames are supported. Syntax validation does not guarantee a date will
exist (for example, February 31).

The managed cron file wakes the launcher each minute. Before creating logs or
contacting Docker or Skody, the launcher checks `schedule.json` in the facility's
timezone. Times skipped by daylight-saving changes are skipped; a repeated local
minute runs at most once. Missed runs while the host is down are not replayed.
`@reboot` runs once per host boot. A due run that overlaps another run of the same
instance is skipped. Different instances have independent locks.

Run a snapshot manually with the instance's wrapper:

```sh
sudo -u skody-adapter-tenant-a /opt/skody-adapter/instances/tenant-a/run.sh
sudo -u skody-adapter-tenant-a /opt/skody-adapter/instances/tenant-a/run.sh --mode delta
```

Delta invocations check Skody's `deltaEnabled` flag. Disabled delta execution
records a successful skip without reading ERP data; unsupported enabled delta
execution fails rather than becoming a snapshot. Both modes share that instance's lock.

To pause one instance, remove its file from `/etc/cron.d/` and wait for any active
run to finish. Its timing remains in `schedule.json`; setup `--apply` re-enables it.
Do not stop the host cron service to pause just one tenant.

Interactive runner output uses the server's shared log formatter. Setup forwards
terminal color support; `FORCE_COLOR=1` enables colors and `NO_COLOR=1` disables
them. With sudo, place the variable after sudo, for example
`sudo FORCE_COLOR=1 ./adapter-skody-setup-linux-x64 --instance tenant-a --apply`.
Saved console logs and NDJSON remain plain. Logs live under `data/runs/<execution-id>/`.

## Images, updates and host requirements

The default image is `skodypublicacr.azurecr.us/canonical/runner:stable`; pulls are
anonymous. Use `--image` for a supplied image or `--pull-policy never` for a local
build. For an existing instance, edit `ADAPTER_IMAGE` and `RUNNER_PULL_POLICY` in
its `.env` explicitly. Installed settings take precedence over ambient shell
variables, and the launcher selects the instance's Compose project explicitly.

Private registries require `--registry-username` and `--registry-password-file`.
Credentials persist in the instance's private `.docker/config.json` and are not
mounted into the runner. The public registry needs no Docker credentials; setup
removes an obsolete login for that registry before pulling anonymously.

Download a newer executable and apply it to each named instance you want to update.
Setup replaces the installed executable while preserving configuration and run data.
It refuses changed launcher/Compose templates and identifies the files to replace;
templates contain instance placeholders, so use the selected instance's rendered
values when reviewing an upgrade. There is no automatic migration of unnamed setups.

PROD `stable` changes through canonical's approved
[release workflow](https://github.com/Skody-AI/canonical/blob/master/runner/README.release.md).
Pin or roll back one instance by changing its image to a supplied `sha-<12>` tag.
The next invocation pulls the selected image; running containers continue unchanged.

Use Ubuntu Server 24.04 LTS x64 with systemd. Keep the clock synchronized and ensure
the VM starts automatically after a host reboot. Configure Hyper-V automatic startup
on the Windows host separately. Network access is required to the ERP, tenant API,
Ubuntu/Docker package repositories, and the registry's login and blob-layer endpoints.

Fresh hosts install Docker using its official signed Ubuntu APT repository. Working
Docker/Compose installations are reused; conflicting runtimes require operator
resolution. The installer provisions the local daemon and does not remove existing
runtime packages. It also installs cron, tzdata, curl, CA certificates and util-linux.
No Node, Bun, libatomic or jq installation is required for the executable.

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
`node src/cli.ts run --instance test --directory /path/to/test-deployment` with a test configuration.

Tests are TypeScript and simulate package/service commands. They write fixtures
only under `.agent/temp/`; they do not install Docker or change host services.
The separate integration test exercises real package/service commands inside a
fresh Ubuntu 24.04 container. It checks that inspection leaves a fresh host untouched,
then installs Docker and Compose using the packaged
installer, checks private file ownership, runs a fixture adapter through Compose,
checks overlap and failure diagnostics, runs two tenant instances independently, and verifies services
and an actual setup-configured cron invocation after restarting the container. It also
checks schedule validation, independent facility timezones and reboot persistence,
and that inspection never changes the timezone or installs the proposed schedule.
Real terminal sessions cover instance selection, configuration and hidden-secret prompts,
the Docker health check, adding another instance, reruns, and cancellation.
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

The integration test requires a local Linux Docker Engine, `script` from util-linux,
and internet access to Ubuntu/Docker package repositories and Docker Hub. It first checks the executable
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
date, and a `dirty` flag; no manual release version is needed. Interactive and manual invocations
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
at build time. Instance placeholders are rendered during setup. Cron and `run.sh` pass the selected instance explicitly. Maintain the logging helpers as ordinary
TypeScript in this repository; no logging generation or synchronization step is needed.
Builds bundle third-party license texts;
`licenses/zx-8.8.0.txt` retains the notices for dependencies embedded inside zx.

## License

[MIT](LICENSE). Bundled dependencies retain their licenses.
