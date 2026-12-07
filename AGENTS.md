# waxdb: Agent Guidelines

## Shipping

What "ship it" means here (the global rule in the user's AGENTS.md says when to cascade):

- Release: add a changeset, push to `main`, merge the "Version Packages" PR; release.yml publishes (see PUBLISHING.md). Confirm with `npm view <package> version` before calling it released or bumping a consumer.
- Deploy: when `packages/server` or `platforms/cf-worker` changed, `pnpm run deploy` (note the `run`: `pnpm deploy` is a pnpm builtin) updates the live service at waxdb.rim.workers.dev, which real clients use. You have the permission, so be careful: deploy only from a clean `main` that matches the release, after the full contract suite passed, and human_ask before running it unless the user named the deploy in this request. Afterwards, check the live service answers.
- Consumers: synqable (`packages/waxdb`). Bump it only when the client API or the protocol changed.
