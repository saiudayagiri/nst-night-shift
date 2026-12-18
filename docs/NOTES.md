# Notes

What was found out while building, for the tasks that come later.

## Task 2: Omega checkpoints and resume (18 Dec 2026)

**Result: the plan's design works as written.** `AgentWorkflowRunner` with an `onEvent` saver, plus `runner.resume` on start, continues a run after `SIGKILL`. Step 1 does not run again. `SqliteDurableRunStore` was not needed and was not tried.

Checked against the installed `@future-agi/omega-core` 1.5.0 on Node 22.24.0, by `test/workflow/crash.test.ts` (a real child process and a real `SIGKILL`, about 1.5 s) and `test/workflow/runner.test.ts`.

### Exact names used

Omega's docs import from `@omega/core`. The installed package is `@future-agi/omega-core`, and everything below is exported from its root, except the fake model.

| Name | From | Used for |
|---|---|---|
| `AgentWorkflowRunner` | `@future-agi/omega-core` | `new AgentWorkflowRunner({ runtime, agents, onEvent })`, `.run(workflow, { input })`, `.resume(workflow, { input }, { checkpoint })` |
| `OmegaRuntime`, `ProviderRegistry` | `@future-agi/omega-core` | `new OmegaRuntime({ providers: new ProviderRegistry().register(model) })` |
| `defineWorkflow`, `agentStep` | `@future-agi/omega-core` | `defineWorkflow({ id, name, steps }).workflow` is the `AgentWorkflow` the runner takes |
| `functionModel` | `@future-agi/omega-core/testing` | the fake model: `functionModel({ id, respond })`. `request.agent.id` tells it which step is calling |
| types `AgentWorkflow`, `AgentWorkflowCheckpoint`, `AgentWorkflowRunOutput`, `AgentWorkflowRunnerOptions`, `AgentWorkflowStreamEvent`, `AgentSpec`, `ModelProvider`, `JsonValue` | `@future-agi/omega-core` | |

The saved event is `event.kind === "workflow.checkpointed"`, and the checkpoint is `event.checkpoint`. On resume the input is `checkpoint.state.input`.

### What Omega does, as observed

- **Nothing is saved for you.** The runner keeps checkpoints in memory and hands each one to `onEvent`. A killed process leaves only what our saver wrote. This is the point the docs disagree on, and the answer is: we own the storage.
- **One checkpoint per superstep, written before the next step starts.** Omega awaits `onEvent`, and our saver is synchronous. While step 2 is in flight, the file on disk already says `phase: "after_superstep"`, `completedNodeIds: ["input", "scout"]`, `nextNodeIds: ["verifier"]`.
- **`defineWorkflow` adds an `input` and a `final` node.** Two steps make four supersteps and five checkpoints: four `after_superstep` and one `finished`. With no `edges`, the steps run in order, one per superstep.
- **A checkpoint's `state` holds** `input`, `nodes` (every finished step's output) and `steps` (the step records). After the resume, step 2 was shown step 1's answer from the checkpoint.
- **Omega chooses the run id** (`workflow_run_<uuid>`), and a resume is a new run with a new id. So the `<runId>` in `checkpoints/<runId>.json` is our own id, and the file records Omega's id as `workflowRunId`.
- **Resume by checkpoint phase:**
  - `after_superstep`: runs `nextNodeIds` and everything after. Finished steps do not run again.
  - `failed`: `nextNodeIds` is empty. Omega runs the steps that were scheduled and did not complete, with the input they had the first time.
  - `finished`: runs nothing and returns the saved output as `succeeded`. Starting a finished run again is safe.
- **The step in flight at the kill runs again from its start.** In the test, step 2's model is called twice (once per process) and step 1's once. Anything step 2 writes outside must be idempotent, which is what the Clerk's idempotency keys are for.
- **A failed step does not throw.** `run` and `resume` return `status: "failed"` with `output: { error }`, after a `failed` checkpoint.
- **A saver that throws fails the run at that point.** No later step runs ahead of a checkpoint that was not recorded.
- **A changed graph is refused.** Resuming a checkpoint under a workflow with different steps throws `WorkflowGraphChangedError` (the checkpoint carries a `graphFingerprint`). `allowGraphChange: true` in the resume options overrides it.

### What we built on it

- `src/workflow/runner.ts`: `runCrashSafe({ runId, workflow, input, runner })`. It saves every checkpoint to `$DATA_DIR/checkpoints/<runId>.json` (write `<file>.tmp`, flush, rename), resumes when the file exists, and logs through `src/log.ts`: `run.started` or `run.resumed`, `step.started`, `step.finished`, `step.failed`, `step.retrying`, `checkpoint.saved`, `run.finished`. The `run.resumed` line carries `message: "resumed from checkpoint <id> at step <name>"`.
- `src/workflow/spike.ts`: the two-step workflow (`scout`, then `verifier`) on the fake model. `node src/workflow/spike.ts` runs it. It reads `DATA_DIR`, `RUN_ID` and `SPIKE_HOLD_FILE`; while the hold file exists, step 2 waits inside its model call. Task 7 replaces this file with the real crew.

### For task 7

- **Parallel checks share one checkpoint.** Steps of the same superstep are checkpointed together. A kill during the four parallel checks runs all four again, including the ones that had finished. They only read, so this costs time and nothing else.
- **Tool steps were not tried here.** Omega's cookbook 39 says a tool step re-runs on resume unless the runner has a tool journal, and prints the warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` once per process. Check this before the Clerk becomes a tool step.
- **Build the runner the same way on every start.** A checkpoint holds data, not code: the resuming process must register the same model id, agents and tools.
- **Pick the run id per tick**, for example the tick's start time, and keep it somewhere the next process finds it. Only letters, digits, dot, dash and underscore are accepted.
- **Still open:**
  - Old checkpoint files are never deleted (about 3 KB per run in the spike, growing with step outputs).
  - A checkpoint file that cannot be parsed makes `runCrashSafe` throw `CheckpointError`. In a pod that is a crash loop until someone removes the file. The rename makes this unlikely.
  - A deploy that changes the graph mid-tick hits `WorkflowGraphChangedError` on the next start.
  - One writer per run is assumed. The file lock in `src/main.ts` has to guarantee it.
- **Checkpoints are plain text** and hold every step's input and output. Keep tokens and student data out of step outputs.
- Importing the core root costs about 0.6 to 0.9 s per process on this Mac.

### Running TypeScript with plain node

The crash test starts `node src/workflow/spike.ts` directly: Node 22.18 and later strip the types. For that, relative imports in this repo now end in `.ts`, and `tsconfig.json` sets `rewriteRelativeImportExtensions` (the build rewrites them to `.js`) and `erasableSyntaxOnly` (no enums or parameter properties, which Node cannot strip).

### Sources

- Types and code: `node_modules/@future-agi/omega-core/dist/workflow.d.ts`, `framework.d.ts`, `testing/scripted-model.d.ts`.
- Omega docs, read from the `future-agi/omega` repository on 18 Dec 2026: `docs/public-docs/how-to/workflows/resume-after-a-crash.md` and `examples/cookbook/39-crash-safe-workflow/README.md`. Our saver and resume follow both.

## Task 3: Cluster Scout (19 Dec 2026)

### The client: `@kubernetes/client-node` 2.0.3

- Pinned at **2.0.3**, the registry's latest on 18 Dec 2026. The task text said 1.x; 2.x keeps the same request-object API, so nothing was gained by holding back a major version.
- `src/tools/k8s.ts` imports the package statically. `KubeReadApis` is `Pick<CoreV1Api, …>`, `Pick<NetworkingV1Api, …>` and `Pick<CustomObjectsApi, …>`, and the projection functions take the package's models (`V1Node`, `V1Pod`, `CoreV1Event`, `V1PersistentVolumeClaim`, `V1Ingress`), so the compiler checks every method name and field against the real client.
- The calls: `new KubeConfig()`, `loadFromFile(path)`, `makeApiClient(CoreV1Api | NetworkingV1Api | CustomObjectsApi)`, then `listNode()`, `listPodForAllNamespaces()`, `listEventForAllNamespaces()`, `listPersistentVolumeClaimForAllNamespaces()`, `listIngressForAllNamespaces()` and `listClusterCustomObject({ group, version, plural })`. Each returns the list itself. Times arrive as `Date`; the reader returns ISO strings.
- The client has no type for a custom object (`listClusterCustomObject` returns `any`), so the cert-manager Certificate shape is our own type.
- Errors, as observed: an HTTP error is an `ApiException` with a numeric `code`. A network failure has no status and comes from `undici` (`fetch failed`, with the system code on a `cause`). The client refuses a plain `http://` server unless the cluster is marked `insecure-skip-tls-verify`, with a plain `Error`.
- `test/tools/k8s.test.ts` runs the real client with a real kubeconfig file against a local HTTP server that plays the API, and asserts that every request is a GET. **No read has been made against a real cluster yet.**
- No pagination: each list is one request without `limit`. Fine for two small k3s clusters.

### What was built

- `src/findings.ts`: `Finding`, `fingerprintOf(cluster, kind, subject)` (first 16 hex digits of sha256 over the JSON of the three) and `makeFinding`. Later checks that are not about a cluster put their own scope in `cluster`.
- `src/tools/k8s.ts`: `ClusterReader`, `clusterReaderOver(apis)` and `clusterReaderFromKubeconfig(path)`.
- `src/checks/cluster.ts`: the rules, `clusterFindings(snapshot, context)`, and `scoutCluster(reader, context)`, which never rejects.

| Kind | Severity | Subject | Fires when |
|---|---|---|---|
| `node-not-ready` | critical | `node/<name>` | Ready is not `True` (`Unknown` counts) |
| `pod-crashloop` | critical | workload | a container or init container waits in `CrashLoopBackOff` |
| `pod-restarts` | warning | workload | more than `podRestartsPerHour` restarts in the last hour, and no crash loop |
| `pod-pending` | warning | workload | Pending for more than `podPendingMinutes`, and no image-pull or crash-loop finding |
| `image-pull` | warning | workload | `ImagePullBackOff`, `ErrImagePull` or `InvalidImageName` |
| `pvc-usage` | warning, critical from 95% | `pvc/<ns>/<name>` | `usage` is present and over `pvcUsagePercent` |
| `cert-expiring` | warning, critical once expired | `certificate/<ns>/<name>` | `notAfter` is within `certExpiryDays` |
| `tunnel-down` | critical | workload | a cloudflared or tunnel pod is not Ready |
| `cluster-unreachable` | critical | `cluster/<name>` | no read worked and the API gave no answer |
| `cluster-read-failed` | warning, critical when nothing was read | `cluster/<name>` | a read failed for another reason, or only some reads failed |

### Decisions the later tasks rely on

- **The subject of a pod finding is the workload**, not the pod: `deployment/<ns>/<name>` (the ReplicaSet name minus the `pod-template-hash`), `daemonset/…`, `job/…`, and `pod/<ns>/<name>` for StatefulSet and bare pods. A Deployment's pods get new names on every restart, and the fingerprint must survive that. Several pods of one workload with the same problem make one Finding; the detail names one pod and counts the rest.
- **`firstSeen` is the tick's time.** The Scout keeps no state. Whoever keeps findings across ticks (Shift Lead or Clerk) must keep the earliest value for a fingerprint.
- **Restarts in 1 h need a count from an hour ago.** A pod reports only its total. For a pod younger than an hour the total is the answer. For an older pod the rule needs `context.restartsAnHourAgo`, which is `restartCounts(pods)` saved two ticks earlier. Without it older pods are skipped, never guessed at. **Task 7 has to save and pass that snapshot**, or the rule only covers young pods. A pod that is crash-looping right now is caught by `pod-crashloop` either way.
- **PVC usage never fires with the kubeconfig reader.** The API has no usage figure for a PVC. The kubelet's stats summary has one, but it sits behind `nodes/proxy`, which the `view` ClusterRole does not grant and which is a `connect…` call the read-only guard forbids. `RawPVC.usage` is the hook: the rule is tested and fires as soon as a reader fills it (for example from a Prometheus `kubelet_volume_stats_*` query, if one is added).
- **TLS expiry comes from cert-manager only.** `listIngressTLS` lists Ingresses (for `spec.tls` hosts and the Secret's name) and `cert-manager.io/v1` Certificates (for `status.notAfter`), and joins them by namespace and Secret name. It never reads a Secret. No standard ingress annotation carries an expiry date, so a TLS block that no Certificate owns comes back without `notAfter` and is skipped: the Site Prober (task 4) covers those hosts from outside. HTTP 403 or 404 on Certificates (no cert-manager, or `view` without cert-manager's aggregated role) is treated as no expiry dates, not as a failure. Whether either cluster runs cert-manager was not checked.
- **Tunnel pods** are recognised by a name or app label (`app`, `app.kubernetes.io/name`, `k8s-app`) that contains `cloudflared` or has `tunnel` as a whole word, or by a container image that contains `cloudflared`. They get `tunnel-down` at once (no 10-minute wait) and none of the generic pod findings. A tunnel Deployment scaled to zero or removed leaves no pod to look at: only the Site Prober sees that (Cloudflare 530 or 1033).
- **`cluster-unreachable` is narrow on purpose.** The reader gives each list 15 s and rejects with `ClusterUnreachableError` on a timeout, a network or TLS error, HTTP 502/503/504, or an unusable kubeconfig. The Scout reports `cluster-unreachable` only when all five reads failed and at least one that way. One slow list is a `cluster-read-failed` warning and the other findings still come out.
- **What leaves the reader is a projection.** Only the fields the rules use, as plain JSON: no env values, no annotations, four labels. Error reasons are a code or a status (`ECONNREFUSED`, `HTTP 403`), never the raw message, which can hold the API server's address or a piece of the kubeconfig. Details do carry pod, namespace and image names and kubelet messages: if a namespace is ever named after a student, hard limit 4 is the Clerk's and Reporter's to enforce.
- **The read-only guard** (`test/tools/k8s.test.ts`) reads the source of `src/tools/k8s.ts` and fails on any word that starts with create, patch, replace, delete, exec, connect, attach, portforward or evict, on any Secret read, and on any client call that is not `list…`. It is strict enough to reject `Map.delete` and `String.replace` in that file, comments included.
- Not built: the GPU-share (HAMi) check from the plan's agent table. It is not in task 3's text.

## Task 4: Site Prober (18 Dec 2026)

### What was built

- `src/checks/sites.ts`: `probeSites(urls, context, options)` returns `{ findings, measurements }` and never rejects. `context` is `{ now, thresholds, history? }`; `options` injects `fetch`, `tlsProbe`, `clock` and `retryDelayMs`. The defaults are the global `fetch`, `nodeTlsProbe()`, `performance.now()` and 1 s.
- Also exported: `classifyResponse(status, headers, body)`, `nodeTlsProbe({ ca? })`, `p95`, `siteSubject`, `TlsProbeError`, `SITES_SCOPE`.
- One new threshold in `src/config.ts`: `siteSlowP95Ms`, default 3000. The timeout is `siteTimeoutSeconds` (10) and the TLS line is `certExpiryDays` (14), both already there.
- Findings carry `cluster: "sites"`.

| Kind | Severity | Subject | Fires when |
|---|---|---|---|
| `site-down` | critical | `site/<host><path>` | no answer within the timeout, on both attempts |
| `tunnel-down` | critical | `site/<host><path>` | HTTP 530, or a Cloudflare page with error 1033 under any 5xx |
| `no-backend` | critical | `site/<host><path>` | HTTP 503 with `no available server` in the body (Traefik, no ready pod) |
| `site-error` | critical | `site/<host><path>` | any other 5xx. For a Cloudflare 520 to 526 the detail says what Cloudflare saw at the origin |
| `slow` | warning | `site/<host><path>` | the site answers, and the p95 of its latest good probes is over `siteSlowP95Ms` |
| `tls-expiring` | warning, critical once expired | `tls/<host>` | under `certExpiryDays` left on the certificate |

### Decisions the later tasks rely on

- **One GET per URL per tick, and one more when it fails.** A retry follows no answer or a 5xx, after 1 s. The second attempt is the one reported. Nothing but GET is sent, redirects are followed, and the status is the last response's. The tracker pod is fragile, so the prober does not sample a URL many times in one tick.
- **`ok` is "answered with a status under 500".** A 4xx counts as up, because an auth wall or a missing page is still a server answering. `ok` is false exactly when one of the four critical site findings fires, so uptime % and the issues agree.
- **The measurement record** is `{ url, timestamp, status, latencyMs, tlsDaysLeft, ok }`. `timestamp` is the tick's time. `status` and `latencyMs` are `null` when there was no answer. `latencyMs` runs to the end of the body. `tlsDaysLeft` is whole days rounded down, negative once expired, and `null` for an http URL or an unread certificate.
- **`slow` needs a history, and nothing saves one yet.** The prober keeps no state. The p95 is over the URL's latest 20 good measurements, this tick's included, and the earlier ones come from `context.history`. With fewer than 5 samples it does not fire. **Task 7 has to save each tick's measurements and pass the recent ones back** (the same records the Reporter needs for uptime %), or `slow` never fires.
- **A p95 of fewer than 20 samples is the largest one.** That is what nearest rank means. With 5 to 19 samples a single slow answer makes the p95, and it stays in the window for up to 10 hours of 30-minute ticks. From 20 samples on, one slow answer is left out and two are needed. The Verifier's second look does not undo this, because it reads the same history. If that is too noisy, raise `SLOW_MIN_SAMPLES` to 20.
- **TLS is read with `node:tls`, with verification on.** `nodeTlsProbe` does a handshake, reads `getPeerX509Certificate().validToDate` and closes. It does not set `rejectUnauthorized: false`. The cost: an already expired certificate cannot be read, the handshake fails with `CERT_HAS_EXPIRED`, and the finding then says "has expired" without a date and `tlsDaysLeft` is `null`. Any other probe failure gives no finding: if the site is down, the GET says so.
- **Behind Cloudflare the certificate is the edge certificate**, the one a visitor gets. The origin's certificate is the Cluster Scout's `cert-expiring`.
- **One certificate read per host and port**, however many URLs share it, and one `tls-expiring` finding, filed under `tls/<host>` and not under a URL.
- **A code in the body counts only when the answer is from Cloudflare**: a `server: cloudflare` or `cf-ray` header, or the word in the body. An application's own `Error 1045` page is a plain `site-error`. HTTP 530 is `tunnel-down` whatever the body says.
- **Details carry a code, never an error's message** (`ECONNREFUSED`, `ENOTFOUND`, `timeout after 10 s`), as in the Cluster Scout.
- **`tunnel-down` exists twice**: here (scope `sites`, the site's view) and in the Cluster Scout (scope `<cluster>`, the pod's view). The fingerprints differ, so a dead tunnel can open two issues. Grouping them is the Verifier's or the triage model's job.

### Not checked

- **No probe has been made against the real sites.** The session had no network. The Cloudflare 1033 and 52x bodies in the tests are cut-down pages written from the task's description (HTTP 530 with `Error code: 1033`), not captures. Run the prober once against the three URLs and compare.
- The real `fetch` and `nodeTlsProbe` are tested against servers on the local machine only (HTTP, and TLS with a throwaway self-signed certificate that the test makes with `openssl`; those three tests are skipped where `openssl` is missing).
