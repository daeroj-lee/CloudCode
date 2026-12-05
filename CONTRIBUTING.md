# CloudCode changes

Create a feature branch and open a pull request against `main` for CloudCode updates. Include the behavior change, completed checks, and any checks still pending. Do not push updates directly to `main` or merge without the owner's instruction.

Keep credentials, personal profiles, chat history, model downloads, generated reports, and build artifacts out of commits. Use disposable profiles and repositories for tests.

Opening or merging a PR does not authorize installing a build. Run the full current-artifact production gate before staging an update; preserve the installed application's data and rollback flow.
