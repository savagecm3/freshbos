# Releasing (maintainers)

1. Make sure `main` is green.
2. Bump `version` in `package.json` (semver: patch for fixes, minor for features, major for breaking changes) and merge that.
3. Tag the merge commit and push the tag:

   ```sh
   git tag v0.2.0 && git push origin v0.2.0
   ```

The **Release** workflow checks that the tag matches `package.json` and publishes a GitHub Release with generated notes. Installs then see the update banner within 12 hours, and copies made with the deploy button get an **Update Freshbos** pull request on their next run.

Mention anything users must do by hand (a new secret, a changed binding) at the top of the release notes.
