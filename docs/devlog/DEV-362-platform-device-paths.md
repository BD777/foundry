# DEV-362 · Platform identity and Windows workspace paths

Date: 2026-12-06. Deployed to dev and verified on LG-GRAM and sg-chaos. Review is open in [PR #346](https://github.com/BD777/foundry/pull/346).

## Problem and change

The workspace picker removed the trailing separator from `C:/` before browsing. The Windows Worker resolved the resulting `C:` to its drive-specific working directory, so the picker listed folders under the Worker's `.foundry` state directory. Move and Locate also used the trailing-slash helper on submit. The Move dialog had its own parent parser that could lose the drive separator when suggesting a destination.

[Phase A design](../design/platform-interface.md) records the inventory and rollout. The protocol exposes a shared platform descriptor and path grammar. A Worker reports optional `DeviceSystem.platformId`; Web can infer older devices from reported OS and kernel metadata. Native resolution stays in the Worker. Add, Locate, and Move use the selected device's syntax for browsing, navigation, and submission. Bare drive designators become roots at folder-input boundaries. Ambiguous drive-relative and current-drive-rooted input require a fully qualified path. Ordinary typed UNC shares are accepted.

## Dev rollout

| Surface        | Version and verification                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server         | `03137cfbcaf0`. Reload handoff succeeded and `/healthz` returned OK. The live device projections contain `system.platformId: windows` for LG-GRAM and `linux` for sg-chaos. |
| Web            | `01676e09620d5937`. Public version and asset checks passed after the Server rollout.                                                                                        |
| Worker release | `0.5.7-dev.547.g076de2b8.local.1796559899`. Published after Web.                                                                                                            |
| LG-GRAM        | Update succeeded and reconnected. Loaded execution host PID 496 pointed at the new runtime.                                                                                 |
| sg-chaos       | Update succeeded and reconnected. Loaded execution host PID 513142 pointed at the new runtime. A previous execution host was still live during handoff.                     |

The deploy source guard required naming the live Server and Web artifacts being replaced. Compared the source manifests against the local main tip with the DEV-359/360/361 changes and the DEV-362 diff. The Server's Go-source differences were the generated device model/schema and the registration test. Web's differing files were in the DEV-362 change. The deploy script retained its normal rollback copies.

## Checks and acceptance

- Protocol path tests, 26 targeted Worker tests, 38 targeted Web tests, four targeted Go cases, Worker/Web typechecks, production Web build, and all 15 UI audits passed. Contract generation, contract/OpenAPI audit and module audit passed (57 recorded leaks, zero new leak files).
- The [Windows Worker run](https://github.com/BD777/foundry/actions/runs/47649583039) passed shared syntax and the Windows paths/ACL test step on the submitted code, including native listing from a nested cwd. The remaining packaging/install checks were still running when this evidence was recorded.
- Using the deployed runtime on LG-GRAM, from below the drive root, `C:`, `C:/`, and `C:\` resolved to `C:\` and listed 28 directories. `C:\Users\` resolved to `C:\Users` and listed five subdirectories. `D:/` resolved to `D:\` and listed 19 directories. The Worker refused `C:Users` and `\Users`. Registering a disposable folder through the Worker's existing-folder and initialization entry points persisted the absolute native spelling in both the workspace file and isolated registry. The folder and registry were removed afterward. The sg-chaos runtime resolved and listed `/`.
- The `e2e-alice` account received 404 from the real device browse endpoint for the personally owned LG-GRAM. The before/after and POSIX screenshots use the actual dev UI with the Worker listings replayed in the browser. The browser replay verified selection of Users, Parent returning to the drive root, keyboard submission, and a 390 px dark viewport without horizontal overflow. The browse payload changed from `C:` to `C:\`. The disposable folder submit payload matched the installed Worker’s persisted path exactly. Windows persistence was checked locally on the device with the disposable folder, so browser-to-Server persistence on that laptop remains unverified. The drive roots were only read. No test data was added to the person's account. Native UNC access remains unverified because no test share was used.

Manual acceptance in the device's owning account: open Workspaces, select LG-GRAM, then Add workspace. Type `C:/`, `C:\`, or `C:`; each should show drive folders such as Users and Windows. Select Users and use Parent to return to the drive root. Type `D:/` to see the second drive. The same dialog on a POSIX device should still list `/` as its root.
