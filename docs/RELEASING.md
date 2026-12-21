# Releasing midnight-cast

Work lands on `next-release` through pull requests. A release is a pull request from `next-release` into `main`, followed by a GitHub release that publishes to npm. Everything below runs from a clean checkout of `next-release` with `npm ci`.

## Before opening the release pull request

Bring the data midnight-cast bundles up to date, because it ships with the release and goes stale between releases.

```bash
npm run build
npm run live-check -- preview
BLOCKFROST_PREPROD_PROJECT_ID=<preprod project id> npm run live-check -- preprod
BLOCKFROST_MAINNET_PROJECT_ID=<mainnet project id> npm run live-check -- mainnet
npm run error-codes
npm run runbooks-index -- --check
BLOCKFROST_PREPROD_PROJECT_ID=<preprod project id> BLOCKFROST_MAINNET_PROJECT_ID=<mainnet project id> npm run fixtures -- --check
```

Blockfrost closes Midnight Preprod on 30 December 2026 and Midnight Mainnet on 31 January 2027. After that, check those networks through other endpoints: `midnight-cast config init` with them for `live-check`, and the `LIVE_<NETWORK>_RPC`, `LIVE_<NETWORK>_INDEXER_HTTP` and `LIVE_<NETWORK>_INDEXER_WS` variables for `npm run fixtures`. CI takes them from repository secrets of the same names; without them, a closed network is reported as unchecked rather than failing, and doesn't block publishing (see [LIVE-CHECKS.md](./LIVE-CHECKS.md#preprod-mainnet-and-blockfrost)).

The live checks compare each network with `src/data/support-matrix.json` and with the matrix Midnight publishes. Update the bundled matrix for anything they report as drift, and set its `updated` field to the current month. `npm run error-codes` compares `src/data/error-codes.json` with the node source at the release mainnet runs. `npm run runbooks-index -- --check` compares the bundled runbook strings with the service desk's lookup table on `main`; if it differs, run `npm run runbooks-index` and review the diff. `npm run fixtures -- --check` compares live responses and the indexer schemas with `test/fixtures/`; if it reports drift, re-record with `npm run fixtures`, review the diff, and fix any parser it affects.

Then run `midnight-cast versions <network>` against each network as a last look at what a user will see, and `npm run smoke:tarball` to try the package exactly as npm will ship it.

Finally, prepare the version:

- Move the `Unreleased` section of `CHANGELOG.md` under the new version and date, and call out any breaking change, including any change that bumps the JSON `schemaVersion`.
- Set the version with `npm version <x.y.z> --no-git-tag-version`, which updates `package.json` and `package-lock.json`, and `server.json`, the MCP Registry entry, through the `version` script.
- Commit both on a branch and merge them into `next-release` through a pull request.

## The release pull request

Open a pull request from `next-release` into `main`. Its required checks are:

- the unit tests on Linux, macOS and Windows with Node 20, 22 and 24 (`test.yml`);
- the live checks for preview, preprod and mainnet, the live smoke tests, the error code check and the response shape check (`live.yml`);
- the packed tarball, installed and run on Node 20, 22 and 24 and on Windows (`tarball.yml`, which also runs offline on pull requests into `next-release`);
- the standalone binaries (`binaries.yml`): Linux builds the Linux binaries, macOS builds and signs the macOS ones, since Apple silicon won't run a binary whose signature doesn't verify, and Windows builds its own, since one cross-compiled on Linux crashed there. Each binary is then run and installed from a local release on its own OS and architecture: Linux x64 and arm64 (glibc on the runner, musl in Alpine, and x64 glibc again in Debian), macOS arm64 and x64, and Windows x64. Pull requests into `next-release` smoke them offline.

The live checks fail during a network outage. Report the outage to Midnight's service desk and re-run them once the network recovers; see [LIVE-CHECKS.md](./LIVE-CHECKS.md).

## Publishing

After the pull request merges, create a GitHub release that targets `main`, tagged `v<x.y.z>`, with the changelog section as its notes. Publishing it starts `publish.yml`, which:

1. runs the tarball smoke test again on the merged code, and keeps the tarball the Linux Node 24 job tested;
2. confirms that a full live check on `main` (a scheduled run or a push, not a manual run that may cover one network) succeeded within the last 24 hours, and that no `live-check` issue is open, since the live check keeps one open for each network while it reports drift or an outage;
3. publishes that tested tarball to npm through trusted publishing, from a job in the `npm-publish` environment that checks out and installs nothing and runs no package scripts, so no dependency's install script runs while the job can get the OIDC token. The jobs that build the tarball and the binaries install dependencies without their scripts too, so none can change what is published. It first checks that there is exactly one tarball, and that it is midnight-cast at the release tag's version. Trusted publishing needs no npm token and adds provenance itself (see [npm trusted publishing](#npm-trusted-publishing)). The workflow then lists that version in the MCP Registry: it waits until npm serves the version, then runs `mcp-publisher publish` with GitHub's OIDC login, which needs no secret. The registry checks that the package's `mcpName` matches `server.json`, so if that job fails, re-run it once npm has the version;
4. separately, builds the standalone binaries, smokes them, records build provenance from a job that only downloads the archives and attests them, and, once steps 1 and 2 have passed, attaches the archives, `SHA256SUMS`, `install.sh` and `install.ps1` to the GitHub release.

npm doesn't wait for step 4, since the binaries are an extra channel. If a binary job fails after npm has published, re-run the failed jobs from the workflow run; until it passes, the release has no binaries and the install one-liner returns 404.

If the last full live check is older than 24 hours, wait for the next scheduled run or push to `main`, then re-run the failed job. If a `live-check` issue is open, resolve the drift or wait for the outage to clear; the issue closes itself once the network is clean.

Once it has published, check the release from a clean directory:

```bash
npx midnight-cast@<x.y.z> --version
npx midnight-cast@<x.y.z> explain --json
```

And the binaries, with the installer and the provenance the release recorded:

```bash
curl -fsSL https://github.com/Kanasjnr/midnight-cast/releases/latest/download/install.sh | sh
gh release download v<x.y.z> --repo Kanasjnr/midnight-cast --pattern 'midnight-cast-linux-x64.tar.gz'
gh attestation verify midnight-cast-linux-x64.tar.gz --repo Kanasjnr/midnight-cast
```

## npm trusted publishing

`publish.yml` publishes to npm with GitHub's OIDC token rather than an npm token, so there's no secret to expire. npm adds provenance to every version published this way. It needs npm 11.5.1 or later, which the job's Node 24 has, and a one-time setting on npmjs.com by a maintainer of the package:

1. On npmjs.com, open the `midnight-cast` package, then **Settings**, then **Trusted Publisher**, and choose **GitHub Actions**.
2. Enter `Kanasjnr` as the organization or user, `midnight-cast` as the repository and `publish.yml` as the workflow filename. Enter `npm-publish` as the environment, and allow `npm publish`, not only staged publishes.
3. Once a release has published this way, set **Publishing access** to **Require two-factor authentication and disallow tokens**, so no token can publish the package.

The publish job runs in the `npm-publish` environment, which GitHub creates the first time a release uses it. To add a gate in front of npm, open **Settings**, then **Environments**, then `npm-publish` on GitHub, add yourself as a required reviewer, and limit its deployment tags to `v*`. The run then waits for an approval before anything reaches npm. npm only accepts a publish from that environment because the trusted publisher names it, so a job that skips the environment can't publish.

0.2.0 was published by hand, without provenance, because the job's old `NPM_TOKEN` secret had lost publish rights. The secret isn't used any more and can be deleted.

