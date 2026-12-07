# Linux x64 runners

Configure the runner pools using repository or organization variables in GitHub Actions.

| Variable | Workflows |
| --- | --- |
| `CI_LINUX_RUNNER` | All other configurable Linux x64 jobs, including `ci.yml` (except `runner-vm`), `server-image.yml`'s `image` job, `release-verify.yml`, `follow-omni.yml`, `linux-image.yml`, `boot-check.yml`, `commitlint.yml`, `acp-drift.yml`, and `herdr-harness.yml` |
| `CI_RELEASE_LINUX_RUNNER` | `release.yml`, `desktop-build.yml` (called by `release.yml` with `secrets: inherit`), `scheduler-release.yml`, and the publishing jobs in `server-image.yml` (`publish`, `record`, and `server-lane`) |

Use a dedicated release pool with its own labels. Both pools must meet the same single-use ephemeral
VM isolation requirements below. The CI pool also runs `follow-omni.yml`, which has jobs with
`contents: write`. In `ci.yml`, `runner-vm` always uses GitHub-hosted `ubuntu-24.04` because its
disposable VM check requires that environment.

Use a plain label (`linux-x64-ephemeral`), a JSON-quoted label (`"linux-x64-ephemeral"`), or a
non-empty JSON array of labels (`["self-hosted","linux","x64"]`). Omit leading and trailing whitespace.
An unset or empty value, `""`, `[]`, or an array with an empty first label falls back to
`ubuntu-24.04`. Malformed JSON fails runner selection when a job is eligible to use the variable.
Linux ARM64, macOS, and Windows use their existing runners.

In a public repository, fork PRs control their workflow YAML, so the runner selection expression
provides defense in depth. Enforce the boundary in GitHub settings and in the runner infrastructure.

- Enable **Require approval for all external contributors** and restrict each runner group's access
  to the intended repositories and trusted workflow refs. Restrict the release group to trusted
  release workflow refs. [Approval settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#controlling-changes-from-forks-to-workflows-in-public-repositories) · [Runner group access](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access)
- Destroy each single-use VM after its job. Allow internet-only egress and block RFC 1918 networks,
  link-local addresses, and host or cloud metadata endpoints. Keep disks, caches, and Docker daemons
  isolated across trust levels.

Treat `merge_group` as post-review PR code running on trusted runners. Export `ImageOS` and
`ImageVersion` from custom runner images and bump the version on image updates so `actions/cache`
keys that use those values rotate.
