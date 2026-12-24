# Skody adapter setup

Prepare an **Ubuntu Server 24.04 LTS VM with systemd** for the Skody JobBOSS
snapshot container. The Linux executable includes Node and its dependencies;
the customer host needs no Node installation or source checkout.

Setup checks Docker Engine, Docker Compose, and the launcher's dependencies. It
installs missing packages, enables Docker and cron at boot, and creates the
deployment files under `/opt/skody-adapter`. It confirms the proposed changes
before applying them. Running it again preserves existing files and run data.

## Download and run

Download `adapter-skody-setup-linux-x64.tar.gz` and `SHA256SUMS` from
[GitHub Releases](https://github.com/Skody-AI/adapter-skody-setup/releases).
For the recommended x64 Ubuntu VM:

```sh
sha256sum --check SHA256SUMS
tar -xzf adapter-skody-setup-linux-x64.tar.gz
sudo ./adapter-skody-setup-linux-x64
```

Setup asks for the shop's IANA timezone, SQL hostname, port, database, Windows
domain and username, SQL password, Skody integration API key, tenant URL, and
local image name. Password and API-key input are hidden. SQL encryption and
certificate verification are enabled by default.

Skody supplies the tenant URL and integration API key. The customer supplies the
ERP credentials and connectivity. Establish any required VPN on the VM before
running snapshots; setup does not configure Hyper-V, networking, or VPN access.

To import an existing tenant JSON configuration instead of entering SQL settings:

```sh
sudo ./adapter-skody-setup-linux-x64 \
  --config ./adapter.config.json \
  --skody-url https://customer.example.invalid
```

The JSON uses the same `version`, `IANA_TIMEZONE`, and `ERP_CONNECTION` structure
as the runner. Other sections, including `VPN`, are preserved. See
[the example](templates/adapter.config.example.json). Existing VPN settings are
not interpreted by setup or the runner.

For unattended setup, supply files for both configuration and the integration
key. Keep the input files private; their contents include credentials.

```sh
sudo ./adapter-skody-setup-linux-x64 \
  --config ./adapter.config.json \
  --api-key-file ./integration-key \
  --skody-url https://customer.example.invalid \
  --image skody-canonical-runner:local \
  --yes
```

`--yes` explicitly authorizes package installation, service activation, and file
creation without prompts. Credentials are read from prompts or files, never
passed as command arguments or printed in the setup summary.

## Installed files

| File or directory              | Purpose                                             | Owner and mode       |
| ------------------------------ | --------------------------------------------------- | -------------------- |
| `.env`                         | Image, Skody URL, timeout, retention                | root, `0600`         |
| `config/adapter.config.json`   | ERP connection, credentials, timezone               | UID/GID 1000, `0600` |
| `secrets/skody-api-key`        | Supplied integration key only                       | UID/GID 1000, `0600` |
| `compose.yaml`, `cron.example` | Container settings and an inactive schedule example | root, `0644`         |
| `run.sh`                       | Snapshot launcher and startup diagnostics           | root, `0755`         |
| `config/`, `secrets/`, `data/` | Private configuration and persistent run data       | UID/GID 1000, `0700` |
| `.docker/`                     | Deployment-specific Docker client settings          | root, `0700`         |

The container runs as UID/GID 1000. Configuration and secrets are mounted
read-only. Mapping is bundled inside the adapter image; there is no host mapping
file. Each execution's logs and artifacts remain together under
`data/runs/<executionId>/`, with cleanup handled by the runner.

On reruns, setup creates missing files and repairs their permissions. It keeps
existing contents, including modified Compose/launcher files and schedules.
Supplying a different config, key, URL, or image stops setup instead of silently
replacing that setting. Edit the installed file explicitly when changing it;
the next execution reads it again. Setup is for provisioning, not upgrading an
existing deployment's templates. Run one setup process at a time.

## First snapshot and scheduling

The adapter image must already be built or loaded into the VM's Docker daemon.
Setup reports a missing image. **ACR publishing, authentication, and image pulling
remain separate work**; the templates retain their commented TODOs and disable
pulling.

Setup validates Compose configuration but does not contact the ERP or Skody API,
run a snapshot, or activate a cron schedule. Start the first snapshot explicitly:

```sh
sudo /opt/skody-adapter/run.sh
sudo ls -lt /opt/skody-adapter/data/runs/
```

A real run publishes data to the configured tenant. Check that execution's
`console.log`, `diagnostics.ndjson`, and `status.json`. After verifying success,
choose the schedule with the customer and enable it:

```sh
sudoedit /opt/skody-adapter/cron.example
sudo install -m 0644 /opt/skody-adapter/cron.example /etc/cron.d/skody-adapter
timedatectl
```

The example is daily at 01:00 in the VM's timezone. Overlapping invocations skip
immediately. Verify the next scheduled execution after a VM reboot. Configure
Hyper-V VM automatic startup separately on the Windows host.

## Docker installation

Fresh hosts use [Docker's official Ubuntu APT instructions](https://docs.docker.com/engine/install/ubuntu/),
including its signed repository and Compose plugin. Existing working Engine and
Compose installations are reused. Ubuntu's `docker.io` uses Ubuntu's
`docker-compose-v2` package when Compose is missing. Other conflicting or unknown
runtime installations require operator resolution; setup never removes them.

The launcher also requires `curl`, `jq`, `util-linux`, `cron`, and CA certificates.
Installation needs access to Ubuntu package repositories and, when installing
Docker CE, `download.docker.com`. The deployment uses the local system Docker
daemon, not Docker Desktop or a remote Docker context.

## Develop and release

Development takes place in `proto-skody/adapter-skody-setup/`, next to
`canonical-schema/`. Like canonical, the directory is embedded using
git-subrepo 0.4.9. It remains ordinary tracked files, so normal monorepo clones
already contain the installer and CI tests the checked-out content.

The package also builds independently in the public
[`Skody-AI/adapter-skody-setup`](https://github.com/Skody-AI/adapter-skody-setup)
repository. It has no dependency on the canonical or Skody server packages and reuses the
TypeScript/zx, esbuild, and [Node SEA](https://nodejs.org/api/single-executable-applications.html)
packaging approach from [entra-skody-setup](https://github.com/Skody-AI/entra-skody-setup).

With Node 22.18 or newer, run from `adapter-skody-setup/` (or the standalone repository root):

```sh
npm ci
npm test
node src/cli.ts --help
```

Tests are TypeScript and simulate package/service commands. They write fixtures
only under `.agent/temp/`; they do not install Docker or change host services.
A fresh Ubuntu VM install and a real ERP snapshot remain deployment acceptance
checks.

Build on Linux with a current Node LTS distribution supporting `--build-sea`
(Node 25.5 or newer) and its matching license:

```sh
npm run build:exe
# If the Node distribution's LICENSE isn't alongside its bin/ directory:
npm run build:exe -- --node-license /path/to/node/LICENSE
SETUP_TEST_EXE="$PWD/dist/adapter-skody-setup-linux-x64" node --test test/cli.test.ts
```

The output targets the build host's architecture. CI builds and tests Linux x64
on Ubuntu 24.04. A release includes the executable, README, project license,
third-party notices, Node license, and archive checksum. `--version` reports the
Git commit SHA, commit date, and build date; no manual release version is needed.

The monorepo's Adapter Setup CI workflow validates changes to this directory and
canonical's deployment templates. It checks template consistency, formatting,
TypeScript tests, and the standalone executable. Builds never fetch upstream
source. CI does not publish a release.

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
the executable as a `sha-<full-commit>` GitHub Release.

Deployment templates are vendored from the canonical runner and embedded at
build time. Refresh them intentionally when the runner's deployment contract
changes:

```sh
npm run sync-templates -- /path/to/canonical
npm run sync-templates -- /path/to/canonical --check
npm test
```

Review the resulting diff. This does not fetch a container image or introduce a
runtime dependency on canonical. Builds bundle third-party license texts;
`licenses/zx-8.8.0.txt` retains the notices for dependencies embedded inside zx.

## License

[MIT](LICENSE). Bundled dependencies retain their licenses.
