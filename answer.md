# Answers to review comment on PR #35 (@Visions-Nicolas)

> Comment: https://github.com/Prometheus-X-association/consent-manager/pull/35#issuecomment-6918999507

Thanks for the careful review — points 2 and 3 were both valid and are now fixed in this branch.
Investigating them turned up two further defects in the same area, which are fixed too (§4).

---

## 1. Why the switch from `gitpkg` to a locally packed `vendor/` tarball was needed

**The gitpkg service is dead.** `gitpkg.now.sh` redirects to `gitpkg.vercel.app`, which now answers
every request with HTTP `402 Payment Required` / `DEPLOYMENT_DISABLED`:

```
$ curl -sL "https://gitpkg.now.sh/Prometheus-X-association/contract-consent-agent/contract-agent?v1.0.0"
Payment required

DEPLOYMENT_DISABLED
```

So the dependency line still on `main`

```json
"contract-agent": "https://gitpkg.now.sh/Prometheus-X-association/contract-consent-agent/contract-agent?v1.0.0"
```

makes `npm install` fail for everybody — locally, in Docker and in CI. It is not a proxy or
network-policy issue on our side; the third-party service itself is switched off.

Beyond the immediate outage, relying on gitpkg meant:

- a **third-party, single-maintainer rewriting proxy** sat in the critical path of every install of
  this project, with no SLA and no mirror;
- the tarball it produced was **not reproducible** — generated on the fly, per request;
- it could not be used in **air-gapped / restricted build environments**.

The replacement does exactly what gitpkg did (take the `contract-agent` subdirectory of a public
repo and turn it into an installable tarball), using only tools we already depend on — `git clone`
and `npm pack`. This works because the subdirectory commits its own `dist/` and declares
`"files": ["dist"]`, so `npm pack` alone yields a complete, installable package with no build step.

You were right that none of this was written down. It now is — see §2.

> Longer term the clean fix is for `contract-agent` to be published to a real registry (npm, or a
> GitHub Packages registry under `Prometheus-X-association`). The vendoring step exists only because
> no published artifact is available today, and I'm happy to drop it as soon as one is.

---

## 2. Install instructions — FIXED

Correct, and the ordering constraint is real: `vendor/` is in `.gitignore` (and `.dockerignore`),
and `package.json` points at `file:./vendor/contract-agent.tgz`, so `npm run vendor:contract-agent`
must run **before** `npm install`.

`README.md` now documents this in three places:

- **Prerequisites** — a bullet for `git` + github.com access, linking to the new section.
- **Installation → Locally** — the `npm run vendor:contract-agent` step, in the right order, with a
  comment explaining why it cannot be skipped.
- **A new "The `contract-agent` dependency" section** — what the script does, why gitpkg was
  dropped, when to re-run it, and that the Docker build does the equivalent itself.
- **A new "Upgrading `contract-agent`" subsection** — see §3.

I'll mirror the short version into the PR description as well.

---

## 3. Version drift between `package.json` and the Dockerfile — FIXED

You're right, and the oversight is mine: the Dockerfile stage was written first against the Visions
repo, and I didn't move it over when I repointed the npm script at the Prometheus-X repo.

**Source of truth is now `Prometheus-X-association/contract-consent-agent` at `v1.0.0`**, since that
is the upstream org of this repository and the tag `main` already referenced through gitpkg. It is
also the only repo carrying a `v1.0.0` tag — the `-beta.*` tags exist only on the Visions fork.

Realigning is risk-free; I diffed the two trees before changing anything:

```
$ diff -rq ca-ptx/contract-agent ca-vis/contract-agent
Files ca-ptx/contract-agent/package.json and ca-vis/contract-agent/package.json differ

$ diff ca-ptx/contract-agent/package.json ca-vis/contract-agent/package.json
3c3
<   "version": "1.0.0",
---
>   "version": "1.0.0-beta.3",
70a71
>     "stripe": "^16.12.0",
```

`src/` and `dist/` are byte-identical. The only differences are the version string and an unused
`stripe` dependency that PTX `v1.0.0` already dropped — so the move is strictly an improvement
(one fewer transitive dependency, and `stripe` is gone from both lockfiles).

Applied to `docker/app/Dockerfile`:

```diff
-ARG CONTRACT_AGENT_REPO=https://github.com/VisionsOfficial/contract-consent-agent
-ARG CONTRACT_AGENT_REF=v1.0.0-beta.3
+# Keep in sync with the `vendor:contract-agent` script in package.json, which
+# pins the same repo/tag for local (non-Docker) installs.
+ARG CONTRACT_AGENT_REPO=https://github.com/Prometheus-X-association/contract-consent-agent
+ARG CONTRACT_AGENT_REF=v1.0.0
```

The README upgrade section names both locations explicitly so they don't drift again. If you'd
prefer a hard guarantee rather than a convention, I'm happy to add a small CI check asserting that
the `--branch` tag in the npm script and `CONTRACT_AGENT_REF` in the Dockerfile match.

---

## 4. Two further defects found while fixing the above — also FIXED

### 4a. `npm run vendor:contract-agent` failed on a clean checkout

`npm pack --pack-destination ../../vendor` does **not** create its destination directory, so on a
fresh clone (where `vendor/` does not exist yet) the script died:

```
npm error enoent ENOENT: no such file or directory,
  open '.../vendor/contract-agent-1.0.0.tgz'
```

That is precisely the path your point 2 asked us to document, so documenting it without fixing it
would have sent new contributors straight into a broken command. Fixed in `package.json`:

```diff
-"vendor:contract-agent": "rm -rf .tmp-contract-agent && git clone ..."
+"vendor:contract-agent": "rm -rf .tmp-contract-agent && mkdir -p vendor && git clone ..."
```

### 4b. Both lockfiles were still pinned to the Visions `beta.3` tarball

`package-lock.json` and `pnpm-lock.yaml` both still recorded `version: 1.0.0-beta.3` with the
beta.3 integrity hash (`sha512-8DNWeVFm…`), while the vendor script produced the PTX `v1.0.0`
tarball. An integrity mismatch like that makes `npm ci` fail outright. Both lockfiles have been
regenerated and now record `1.0.0` / `sha512-+9SeJ5Az…`, and `stripe` is gone from both.

Regenerating `pnpm-lock.yaml` also dropped a stale `http-proxy-agent` importer entry — that
dependency was added and then removed again within this PR, and the pnpm lockfile had not been
refreshed since. The remaining noise in that file's diff is pnpm refreshing registry deprecation
notices; it is metadata only.

---

## Verification

| Check | Result |
| --- | --- |
| `npm run vendor:contract-agent` from a state with no `vendor/` | packs `contract-agent-1.0.0.tgz` |
| `npm ci --unsafe-perm` against the regenerated lockfile | exit 0; installs `contract-agent@1.0.0` |
| `npm run build` | exit 0 |
| `docker build --target contract-agent-builder` | produces `contract-agent` `1.0.0`, same integrity hash as the local script |

`npm test` was not run to completion: it aborts with
`Error initializing environment. Could not find .env file`, which is the documented
`cp .env.sample .env` setup step and is unrelated to these changes.

---

## Changes in this follow-up

| # | Change | File |
|---|--------|------|
| 1 | Document why gitpkg was replaced, how the vendored tarball works, and when to re-run the script | `README.md` |
| 2 | Add `npm run vendor:contract-agent` before `npm install` in the setup instructions, plus a `git`/network prerequisite | `README.md` |
| 3 | Document the upgrade procedure and name Prometheus-X as source of truth | `README.md` |
| 4 | Repoint the Docker build to `Prometheus-X-association/contract-consent-agent@v1.0.0` | `docker/app/Dockerfile` |
| 5 | `mkdir -p vendor` so the vendor script works on a clean checkout | `package.json` |
| 6 | Regenerate both lockfiles against the `v1.0.0` tarball | `package-lock.json`, `pnpm-lock.yaml` |
| 7 | *(offered)* CI check that the two pinned versions stay aligned | — |
