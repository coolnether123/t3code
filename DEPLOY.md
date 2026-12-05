# Deploy the December 2 PC update

Source `e2dcb7e6d84` includes the native-parent composer fix `2e7aca027dab` and upstream `2321fcf5f52`, the tip of `pingdotgg/t3code` main at the 3:45 a.m. CST fetch on December 2. It retains the parent sidebar and lanes, worker replies, usage pricing, phone controls and provider settings. Antigravity uses upstream's managed-runtime update reporting alongside the fork's quota history. Web and mobile use upstream's translation format.

## Verification

- The web and server production bundles built. On Node 24.19.0, the packaged server reopened an isolated environment and served its descriptor, root page and JavaScript. A schema-only copy of the PC database migrated from 110 to 125 and passed SQLite `quick_check`.
- All 43 packages passed typechecking, followed by successful 40- and 38-package checks on the two upstream updates. The final feature run passed 118 tests with 16 skipped. Chromium exercised native parent and worker replies, the sidebar, Plans and usage reset.
- The broad Windows run had 8,015 passes and 148 failures. Of those, 145 test cases also failed on unmodified upstream, one passed alone, and two fork fixtures passed after updates. The next run had 1,699 passes and 14 failures. Thirteen also failed on unmodified upstream. The image-editor test passed alone. All 599 tests passed for the final 33-file update.

## Release steps

1. Otis #1 waits for the Otis release and verifies the matching action credentials. The December 1 switch failed its root health check, and Windows denied rollback access to the userdata browser directory. Confirm the release owner can restore the offline backup before switching.
2. From the integration checkout, run `$candidate = git rev-parse HEAD`. Preview the switch with `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File scripts/t3-deploy.ps1 -Commit $candidate -DryRun`. Check the SHA and the active supervisor config, `A:/Runtime/T3CodeReleases/deploy-config.json`.
3. In the release window, run the same command without `-DryRun`. The wrapper prepares the commit, waits for idle, backs up userdata and checks the server, web and Tailscale endpoints. Verify that `last-deploy.json` reports a healthy result and `state.json` points to the candidate. The previous good release was `c173c6539a92`.
4. Open the paired origin at `http://127.0.0.1:3774`. Send a test reply to a designated native parent and confirm it appears there. A queued receipt means Otis accepted the message for later delivery.
