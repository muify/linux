# Agent Instructions

## Releases and GitHub tags

- Never create or push a git tag, or create a GitHub Release, unless the user has explicitly
  authorized that exact release beforehand (for example: "Release v1.0.5" or "push tag v1.0.5").
- Release tags and GitHub releases are limited, so every tag/release needs fresh explicit
  permission from the user. Approval for one version never applies to later versions.
- Words like "fix the bug", "test before release", "prepare a release", "commit", or
  "push the fix" are NOT authorization to tag, publish, or release. Commit locally and ask
  for explicit permission before tagging or pushing a release.
- Pushing ordinary commits still follows the user's separate push rule: never push anything
  to a remote without explicit permission for that specific push.
- Any future client release (`linux`, `android`, or `webplayer`) must also update `muify.ir`
  (`muify/webpage`: download links, version badges in both Persian and English,
  `deploy/mirror/install.sh`, mirrored assets in `/srv/muify-site/downloads/`, and redeploy to
  `muify.ir`) as well as `muify/muify.github.io` (`website`) download links.

## Branching and `main` hygiene

- Work directly on `main` (synced with `origin/main`) unless the user explicitly asks for a
  feature branch or pull request.
- If a temporary branch or worktree is created, verify non-breaking behavior, merge it into
  `main` promptly, remove the worktree, and delete the branch once merged so stale branches
  do not accumulate.
- Never leave uncommitted changes or unpushed commits stranded on an old release or feature
  branch.
