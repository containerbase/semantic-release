# semantic-release-pnpm

A pnpm plugin for semantic-release

`publish` retries up to 3 times, after 1, 2 and 4 minutes, when the publish fails with a transient error of the Sigstore provenance services or the npm registry.
pnpm skips the versions it finds in the registry.
