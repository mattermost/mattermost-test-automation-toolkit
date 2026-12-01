# E2E test stack: cache

A shared S3 build cache for compiled app builds, used by CI callers such as mobile and desktop. One action with four
modes, so a job can look a build up, download and unpack a hit, and save a build it had to make. See the
[shared README](../README.md) for Node and the rest of the setup.

Objects are `s3://<bucket>/<caller-key>/<scope>/<build>/<fingerprint>.tar.gz`:

- `scope` is `main`, `pr-<n>` or `branch-<name>`. It is **derived** by the action from the GitHub environment, the event
  payload and the GitHub API, never taken from an input (see below).
- `build` is `ios-simulator-build`, `android-debug-build` or `android-release-build`.
- `fingerprint` is 64 lowercase hex characters.

## Modes

| Mode       | Runs with the role | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookup`   | yes                | Lists the exact key (ListObjectsV2 with the key as its prefix, not HeadObject) in the shared `main` scope of each `read-main-from` caller, in order, then in the run's own scope. A miss is not an error; any S3 error fails the step with its name, so a permission error is visible. Outputs `hit`, `key`, `caller`, `scope`, `size`, `etag`.                                                                                               |
| `save`     | yes                | Checks `files-dir` against the manifest, builds a `.tar.gz` with `tar`, and uploads it with one PutObject, `If-None-Match: *`, a SHA-256 checksum and the bucket owner's account id. A key that already exists (412) is success, `saved=false`, `reason=exists`. **It never fails the step** because the cache could not be written: it warns and sets `saved=false` and a short `reason`. Outputs `saved`, `reason`, `key`, `scope`, `size`. |
| `download` | yes                | Gets the object `lookup` found with `If-Match` on its ETag, refusing it if it is over `size-limit-mb`, before and while streaming, and writes it to `archive-path`.                                                                                                                                                                                                                                                                           |
| `unpack`   | **no**             | Validates then extracts `archive-path` into `dest`. It calls no AWS service and needs no credentials, OIDC token or role: run it in a step of its own. Outputs `path` and `files`.                                                                                                                                                                                                                                                            |

`unpack` checks before extracting: the archive's size and what it inflates to, then a listing of it (`tar -tzvf` and
`tar -tzf`, each read for at most 4 MiB and 60 s). At most the manifest's members and their parent directories; every
entry a regular file or directory (no symbolic link, hard link or device); no absolute path, no `..` segment, no
duplicate; every file exactly one of the manifest's members, each once. It extracts with `--no-same-owner
--no-same-permissions` and checks the result against the manifest again. The iOS member, a single
`Mattermost-simulator-*.app.zip`, is not unpacked further.

A typical job (the shared inputs are repeated in each step; `# ...` stands for them):

```yaml
permissions:
  id-token: write
  contents: read
steps:
  - uses: actions/checkout@...
  - uses: actions/setup-node@... # node-version: "26"
  - id: hit
    uses: mattermost/mattermost-test-automation-toolkit/actions/e2e-test-stack/cache@main
    with:
      mode: lookup
      caller-key: mobile
      build: ios-simulator-build
      fingerprint: ${{ steps.fingerprint.outputs.value }}
      bucket: ${{ vars.E2E_CACHE_BUCKET }}
      role-arn: arn:aws:iam::123456789012:role/e2e-test-stack-cache-mobile
      sha: ${{ github.sha }}
  - if: steps.hit.outputs.hit == 'true'
    uses: mattermost/mattermost-test-automation-toolkit/actions/e2e-test-stack/cache@main
    with:
      mode: download
      key: ${{ steps.hit.outputs.key }}
      etag: ${{ steps.hit.outputs.etag }}
      size: ${{ steps.hit.outputs.size }}
      archive-path: ${{ runner.temp }}/cache.tar.gz
      # ...
  - if: steps.hit.outputs.hit == 'true'
    uses: mattermost/mattermost-test-automation-toolkit/actions/e2e-test-stack/cache@main
    with:
      mode: unpack
      archive-path: ${{ runner.temp }}/cache.tar.gz
      dest: ${{ runner.temp }}/build
      manifest: .github/e2e-cache-manifest.json
      caller-key: mobile
      build: ios-simulator-build
```

## The manifest

`manifest` is a path to a JSON file in the caller's own, trusted checkout:

```json
{
  "ios-simulator-build": ["Mattermost-simulator-*.app.zip"],
  "android-debug-build": [
    "android/app/build/outputs/apk/debug/app-debug.apk",
    "android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"
  ],
  "android-release-build": ["android/app/build/outputs/apk/release/*.apk"]
}
```

Only those three build names are known. Each entry is a relative path with no `..`, no leading `/` and at most one `*`,
in its last segment, standing for one or more characters of a file name. Each pattern must match exactly one file. For
`save`, `files-dir` must hold exactly the members at their manifest paths and nothing else (no other file, no empty
directory), as regular files (a symbolic link or other type is refused), within `size-limit-mb` in total: stage the
build into a clean directory first. A violation is `saved=false` with that reason, and a warning.

## Failure policy

Input validation errors fail the step: a bad `mode`, any invalid input, a missing or malformed manifest, an
`archive-path` or `dest` inside the workspace. Once the inputs are valid, `save` never fails the step: problems with
the build's files, the archive, GitHub, the role or S3 only warn and set `saved=false` with a `reason`. `lookup`,
`download` and `unpack` fail the step on any error (a lookup miss is not one).

## Scope

The scope comes from `GITHUB_EVENT_NAME`, the event payload, `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID` and
`GITHUB_REF_NAME`, plus the inputs `built-repo` (default this repository), `sha` and `pr`, and GitHub reads made with
`github-token` (they need only read access):

- A fork's run (a `workflow_run` whose head repository is not this one, or a pull request whose head repository is not
  its base) may not `save` (`reason=fork`), and `lookup` reads only the shared `main` scopes.
- A `workflow_run` must come from this repository and a `pull_request`, `push`, `workflow_dispatch` or `schedule`
  event. Its `head_branch` is never read.
- With a pull request (the `pr` input, or the `pull_request` event's number): `pr-<n>`, only after GitHub confirms it
  is in `built-repo`, open, not from a fork, based on the default branch, and its head is `sha`.
- `main`, only when `sha` is on the default branch (GitHub's compare of the default branch with `sha` is `identical` or
  `behind`).
- `branch-<name>`, only for this run's own branch ref, in this repository, matching `^[A-Za-z0-9._-]{1,60}$`, when `sha`
  is on that branch (compare `identical` or `behind`).
- Anything else: no `save`, and `lookup` reads only the shared `main` scopes. A GitHub read that fails counts as this.

### What the scope proves and does not prove

It proves `sha` is on the built repository's default branch (or on this run's own branch), or is the verified head of an
open, same-repository pull request. It does not prove `files-dir` was built from `sha`: the action cannot see how the
files were made, so the caller's workflow must build from `sha`. Two cases are not tied to this run's own commit:

- A `workflow_dispatch` run is not required to have `sha` equal `GITHUB_SHA`, because callers start builds of a commit
  they pass as an input and `GITHUB_SHA` is then the workflow's own commit. For `push` and `schedule` runs in the built
  repository `sha` must equal `GITHUB_SHA`, and for `workflow_run` it must equal the triggering run's `head_sha`.
- When `built-repo` is not this repository (for example test-public-project building a mobile commit), the default-branch
  comparison is the only guard on `sha`, and the event's pull request number is not used: pass `pr`.

`built-repo` is chosen by the caller's workflow, not bound to `GITHUB_REPOSITORY`. What limits who can run the action
against a cache is the cache role's trust policy, which only the registered repositories, workflows and branches can
assume.

## The role

`arn:aws:iam::<account id>:role/e2e-test-stack-cache-<caller-key>`, one per caller, assumed through GitHub OIDC the way
`create` assumes its CI role, so the job needs `id-token: write`. The role may `s3:GetObject` on `<caller-key>/*` and
`*/main/*`; `s3:PutObject` on `<caller-key>/*` only with `If-None-Match` (S3 accepts only `*`), so no overwrite and no
multipart; `s3:ListBucket` with a prefix in `<caller-key>/*` or `*/main/*`; no delete. Every request carries the
bucket's account id (from the role ARN) as `ExpectedBucketOwner`. The bucket's lifecycle expires old objects.

## Inputs

| Input                 | Description                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `mode`                | `lookup`, `save`, `download` or `unpack`. Required                                                  |
| `caller-key`          | The repository's key, e.g. `mobile`. Required                                                       |
| `build`               | `ios-simulator-build`, `android-debug-build` or `android-release-build`. Required                   |
| `fingerprint`         | 64 lowercase hex characters. lookup, save, download                                                 |
| `bucket`              | The bucket's name. lookup, save, download                                                           |
| `role-arn`            | The caller's cache role. lookup, save, download                                                     |
| `region`              | The bucket's region. Default `us-east-1`                                                            |
| `manifest`            | Path of the manifest JSON in the checkout. save, unpack                                             |
| `files-dir`           | save: the directory holding exactly the members                                                     |
| `read-main-from`      | lookup, download: comma-separated callers whose `main` scope is read, in order. Default: the caller |
| `built-repo`          | lookup, save: owner/name of the repository built. Default: this repository                          |
| `sha`                 | lookup, save: the built commit, 40 hex characters                                                   |
| `pr`                  | lookup, save: the pull request number, if any                                                       |
| `github-token`        | Read-only token for api.github.com. Default `github.token`                                          |
| `size-limit-mb`       | Files, archive and unpacked size limit, 1 to 2048. Default 500                                      |
| `key`, `etag`, `size` | download: what `lookup` returned                                                                    |
| `archive-path`        | download: where to write; unpack: what to read. Absolute, outside the workspace                     |
| `dest`                | unpack: where to extract. Absolute, outside the workspace, empty or not existing                    |

## Outputs

| Output         | Description                                                                         |
| -------------- | ----------------------------------------------------------------------------------- |
| `hit`          | lookup: `true` or `false`                                                           |
| `key`          | The key found (lookup, download) or written (save); empty on a miss                 |
| `caller`       | lookup: the caller whose scope held the hit                                         |
| `scope`        | lookup: the hit's scope; save: the scope written under                              |
| `size`         | The object's size in bytes (lookup, download); the archive's (save)                 |
| `etag`         | lookup: the ETag to pass to `download`                                              |
| `saved`        | save: `true` when this run wrote the object                                         |
| `reason`       | save: why nothing was written: `exists`, `fork`, `no-scope`, `manifest` or an error |
| `archive-path` | download: the archive written                                                       |
| `path`         | unpack: the directory extracted to                                                  |
| `files`        | unpack: JSON array of the extracted files' absolute paths                           |
