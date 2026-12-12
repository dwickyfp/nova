# Releasing LakeSpace

A release is one version for every LakeSpace container. Pushing a Git tag
`vMAJOR.MINOR.PATCH` runs [Release images](.github/workflows/images.yml),
which publishes the four images of that commit under the same version. A
commit of `main` already has its images, built when it landed and tested
since: the release tags those very images and builds nothing. Only when they
are missing does it build them from the tag.

## What a release produces

| Image | Registry tag | Holds |
|---|---|---|
| Backend | `ghcr.io/dwickyfp/lakespace-backend:vX.Y.Z` | The application: API, SQL proxy, scheduler and workers, metadata migrations |
| Frontend | `ghcr.io/dwickyfp/lakespace-frontend:vX.Y.Z` | The web UI behind nginx |
| Gateway | `ghcr.io/dwickyfp/lakespace-gateway:vX.Y.Z` | The Rust engine: `lakespace-gateway` (DataFusion), `lakespace-server`, `lakespace-worker` (Ballista scheduler and executors) |
| Notebook runtime | `ghcr.io/dwickyfp/lakespace-notebook-runtime:vX.Y.Z` | The notebook kernel image OpenSandbox starts |

- Each tag covers linux/amd64 and linux/arm64; `docker pull` picks the
  host's. The same image also carries its commit tag (12 characters), and
  its label `org.opencontainers.image.revision` names the full commit.
- The packages are public, like the repository. Images are built without
  credentials; every secret is created where LakeSpace is installed.
- A GitHub Release named `vX.Y.Z` lists every image with its digest, followed
  by the changes since the previous release. Versions `v0.x` are marked
  pre-release: they make no production-ready claim.

## Versions

[Semantic Versioning](https://semver.org/): increase

- **PATCH** for fixes that change no API, SQL behavior or metadata schema;
- **MINOR** for new behavior, a new metadata migration or a new setting;
- **MAJOR** for a change that breaks an existing API, SQL statement,
  notebook or saved object. Releases stay at `0.x` until the owner signs
  off production readiness (W5 and R14).

## Cutting a release

1. Merge the work into `main` and wait until CI on `main` is green.
2. Tag that commit and push the tag:

   ```bash
   git fetch origin main
   git tag -a v0.1.0 origin/main -m "LakeSpace v0.1.0"
   git push origin v0.1.0
   ```

3. Release images refuses a tag that is not `vMAJOR.MINOR.PATCH` or whose
   commit is not in `main`. When it finishes, the release page lists the
   images and their digests.

A tag is never moved or reused. A broken release is followed by the next
PATCH version.

## Running a release

```bash
LAKESPACE_VERSION=v0.1.0 scripts/prod-local-up.sh upgrade
```

The script pulls the four images of that version, checks that they come from
one commit, refuses them when the checkout's build inputs differ from that
commit (check out the tag first), and upgrades in place (see
[deploy/production/README.md](deploy/production/README.md)).
