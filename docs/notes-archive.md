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

## Task 5: Clerk (18 Dec 2026)

### What was built

- `src/tools/github.ts`: the `GitHubIssues` interface, `githubIssues({ repo, token, fetch? })` over REST, `githubIssuesFromEnv(repo)` (undefined when `GITHUB_TOKEN` is unset or empty), `GitHubError`, `GitHubRateLimitError` and the route table `GITHUB_ROUTES`.
- `src/agents/clerk.ts`: `runClerk(tick, deps)`, plus `renderIssue`, `handCheck`, `readMarkers`, `detailSignature`, `fileClerkStore` and the constants `NIGHT_SHIFT_LABEL`, `MAX_WRITES_PER_TICK` (20) and `CLOSE_AFTER_ABSENT_TICKS` (3). Plain code, no model and no Omega import.
- `src/config.ts`: new key `issuesRepo`, default `saiudayagiri/nst-night-shift`.
- `test/helpers/fake-github.ts`: a GitHub in memory that speaks REST. The Clerk tests run the real client over its `fetch`, so they cover the requests on the wire too.

### The GitHub client

- **Six routes and no other way out.** `GET` and `POST /repos/{owner}/{repo}/issues`, `PATCH …/issues/{number}`, `POST …/issues/{number}/comments`, and `GET …/labels/{name}` with `POST …/labels`, which together are "ensure label". Every request goes through `send(routeName)`; there is no function that takes a method or a path.
- **An update sends `body`, `state` and `labels` only**, copied field by field. A title cannot be changed, so an issue's title never carries anything that moves (no severity).
- **The guard** (`test/tools/github.test.ts`) reads the source like the k8s one. It fails on a seventh route, on a second place that calls `fetch`, on a `send` that is not given a literal route name, on any path literal outside the table, and on the words delete, merge, push, fork, transfer, dispatch, upload and `put` anywhere in the file, comments included. That is strict enough to reject `Array.push`. Every Clerk test also ends by checking that the fake saw nothing outside the six routes.
- **Lists are paged by number**, 100 per page, until a page comes back short. A list over 10 pages is an error, not a short answer: a cut list would make the Clerk open an issue that already exists further down. Pull requests are left out (the issues endpoint returns them).
- **Rate limits.** The client reads `x-ratelimit-remaining` and `x-ratelimit-reset` from every answer. At 50 or fewer left it sends nothing until the reset and throws `GitHubRateLimitError` with `resetAt`. A 429, or a 403 with `retry-after` or with no quota left, is the rate limit: a `retry-after` up to 60 s is waited out and the request sent once more, anything longer is the same error. It keeps 1 s between two writes. Nothing else is retried: a write whose answer was lost may have happened.
- Errors carry a code (`HTTP 422`, `ECONNRESET`, `timeout after 15 s`), never the response text, the headers or the token.
- **No request has been made against the real GitHub.** The headers (`x-github-api-version: 2022-11-28`, `Bearer` token) and the rate-limit behaviour are from GitHub's REST docs as remembered, not from a capture. The first live run should be watched. The fake refuses a label that does not exist with 422, which is stricter than GitHub may be.

### How the Clerk stays idempotent

- **GitHub is the record.** Each tick lists the open `night-shift` issues first and plans from that list. An issue body ends with two hidden lines: `<!-- night-shift:state {…} -->` and `<!-- fp:<fingerprint> -->`. The state holds the scope, the earliest `firstSeen` (`since`), the severity, a signature of the detail, a hash of the visible text and, after a change, a note about the comment that tells of it.
- **A create is skipped when an open issue has the fingerprint line.** That is the crash case from task 2's notes: killed after the issue was created and before anything was saved, the re-run finds the issue by its line (`test/agents/clerk.test.ts`, "a crash in the middle of a tick").
- **A rewrite is skipped when the hash in the state line equals the hash of the text the Clerk would write.** Comparing hashes and not bodies means GitHub or an editor changing line ends cannot cause a write on every tick.
- **A comment is the hard one, because the client cannot list comments.** The body is rewritten first, and its note says `after: <comment count before>`. If the issue still has that many comments or fewer, the comment is owed and is posted, by this run or by any later one. Killed between the two writes, the re-run posts exactly one comment. If a person comments in that window the count goes up and the Clerk's comment is skipped: at most once, never twice.
- **A close is one PATCH** that sets `state: closed` and puts the reason on top of the body. There is no closing comment, so there is nothing to repeat.
- **Keys.** Every write has the key `<tick id>/<create|update|comment|close>/<fingerprint or issue number>`. Applied keys are kept in the state file for 48 h and a write whose key is there is skipped without a request, which covers a list that has not caught up with a write. The plan said `fingerprint + date`. The tick id is used in place of the date, because a date would swallow a second real change on the same day (warning to critical and back).
- **Local state** is `$DATA_DIR/clerk/state.json` (tmp file, flush, rename): the absent counts, the write count of the current tick, the applied keys, and the open issue of each fingerprint. Losing it costs the absent counts, which start again from zero. A file that cannot be parsed is logged as `clerk.state_unreadable` and ignored, so it cannot become a crash loop.
- **What is still possible:** a duplicate issue when the create succeeded, the process was killed before the save, and the list on the re-run did not show the new issue yet. The Clerk repairs it on a later tick: of two open issues with one fingerprint it closes the newer as a duplicate.

### Decisions the later tasks rely on

- **`runClerk(tick, deps)`.** `tick` is `{ id, now, findings, uncheckedScopes? }`. `id` and `now` must be the same on a re-run, so task 7 has to put both in the workflow input (the checkpoint keeps the input). `now` is a `Date`; the input is JSON, so task 7 converts. `id` takes letters, digits, dot, dash, underscore and colon, up to 64.
- **Pass every verified Finding of the tick.** A fingerprint that is missing counts as absent, and three absent ticks close the issue.
- **A scope that was not checked must not look healthy.** Issues of a scope are left alone (not counted, not closed) when the tick names it in `uncheckedScopes`, or when the tick has a `cluster-unreachable` or `cluster-read-failed` Finding for it. Task 7 should name the scope of any check that threw or was skipped. The Clerk only counts ticks in which it could list the issues.
- **It does not reject for anything GitHub does.** The result is plain JSON: `ok` (false when the list failed), `created`, `updated`, `commented`, `closed`, `unchanged`, `deferred`, `writes`, `stopped` (`write-budget` or `rate-limit`), `errors` and `open`. `open` is the issue number and URL of every fingerprint, which is what the Reporter needs for its links. It does reject when the state file cannot be saved.
- **Never more than 20 writes per tick**, label creation included, and the count is saved before each write, so a re-run of the tick does not get a second 20. New issues go first, critical before warning, then changes, owed comments, silent rewrites and closes. What is left over is done by the next tick, which plans afresh.
- **A comment only when the words change.** The body always shows the detail as it is now (a rewrite does not notify anyone). A comment is added when the severity changes or when `detailSignature` does, and that signature treats every word with a digit in it as the same word. So `12 restarts` to `40 restarts`, `Pending for 40 min` to `70 min` and a pod name with a new hash are silent. The cost: `1 of 2 tunnel pods Ready` to `0 of 2` is silent too. If a check wants a comment for a change, the change has to be in the words or the severity.
- **`firstSeen` is kept in the issue.** The checks set it to the tick's time; the Clerk writes the earliest it has seen into `since` and shows it in UTC and IST.
- **Open issues only.** A problem that returns after its issue was closed gets a new issue, as the task says. So does a problem whose issue a person closed by hand while it was still there: the next tick opens a new one.
- **Labels:** `night-shift` and one of `severity:critical`, `severity:warning`, `severity:info`. Labels that people add are kept when the severity label is swapped.
- **Commands in the body** are `kubectl --context <cluster name from the config> …` (describe, get, logs) and `curl`. The context name is an assumption and the body says so. A subject the Clerk does not know (`repo` and `tracker` findings from task 6) gets "No command is known for this kind of finding yet": add its kind to `WHAT_IS_WRONG`, `TITLES` and `handCheck` when task 6 lands.
- **Hard limit 4:** the detail is cut to one line of 1500 characters, e-mail addresses are removed, and it sits in a code block, so an `@name` in a kubelet message notifies nobody. A namespace or pod named after a student still goes through: the Clerk cannot tell a name from a word.
- **Dry run.** With no client (`githubIssuesFromEnv` gave undefined) nothing is read or written and no state is kept. Every Finding is logged as `clerk.dry_run` with the title and body of the issue it would open, on every tick, because without a read every Finding looks new.
- **Omega:** `runClerk` is safe to run again at any point, so it can be a plain step or a tool step. The tool-journal question from task 2's notes was not tried and no longer decides anything for the Clerk.

## Task 6: Repo Keeper and Data Checker (18 Dec 2026)

### What was built

- `src/tools/github-transport.ts`: `githubTransport(routes, options)`, which is the `send` and the rate-limit handling that used to live inside `github.ts`, unchanged, now taking a route table. Also `GitHubError`, `GitHubRateLimitError` and `parseAnswer`. `github.ts` re-exports what it exported before.
- `src/tools/github-read.ts`: `RepoReader`, `githubReader({ repo, token, fetch? })`, `githubReaderFromEnv(repo)`, the route table `GITHUB_READ_ROUTES` and `getOnly(fetch)`.
- `src/checks/repo.ts`: `checkRepo(reader, context)` returns `{ findings, notes, complete }` and never rejects. Scope `repo`.
- `src/checks/tracker.ts`: `checkTracker(config.tracker, context, { fetch? })` returns `{ findings, measurements, notes, complete }` and never rejects. Scope `tracker`.
- `src/config.ts`: new `tracker: { url, periods }` (default `https://os.nstsdc.org` and `all`, `week`, `month`). `trackerRefreshMaxAgeHours` is now `trackerStaleHours` (default 2), and `trackerCountDropPercent` (default 5) is new. The old name is rejected as an unknown key.
- `src/agents/clerk.ts`: words, titles and hand-check commands for the six new kinds.

| Kind | Severity | Subject | Fires when |
|---|---|---|---|
| `pr-unreviewed` | warning | `pr/<owner>/<repo>/<number>` | an open pull request, not a draft, is more than `prUnreviewedDays` old and nobody has reviewed it |
| `ci-failing` | warning | `ci/<owner>/<repo>/<branch>` | the latest completed run of at least one workflow on `main` ended in `failure`, `timed_out` or `startup_failure` |
| `dependabot-alerts` | warning | `dependabot/<owner>/<repo>` | there is an open alert. The detail counts them by severity |
| `tracker-down` | critical | `tracker/<host>` | `GET /api/health` is not HTTP 200 with `{"ok":true}`, or does not answer in `siteTimeoutSeconds` |
| `tracker-stale` | warning, critical with no cache | `tracker/<host>/<period>` | `cachedAt` is older than `trackerStaleHours`, or null |
| `tracker-count-drop` | warning | `tracker/<host>/<period>` | `count` fell by more than `trackerCountDropPercent` since the previous tick's measurement |

### The two GitHub clients

- **Two route tables over one transport.** The issue client still has its six routes and the reader has four: `GET …/pulls`, `GET …/pulls/{number}/reviews`, `GET …/actions/runs` and `GET …/dependabot/alerts`. Neither can call a route of the other: `send` only takes a name from its own table.
- **The reader is read-only twice over.** Its table holds GET routes only, and its fetch is wrapped in `getOnly`, which turns down any other method before the request is made. `test/tools/github-read.test.ts` checks the table, reads the source for any other method, verb or path, and shows that a write route added to a table would still be stopped (`ERR_NOT_A_GET`).
- **The guard on `github.ts` changed with the move.** It now also reads `github-transport.ts`: the one fetch call is there, and the forbidden words and paths are checked in both files. `send(` must appear in `github.ts` exactly once per route.
- **Rate limit.** Each client keeps its own reading of `x-ratelimit-remaining`. With one token both see the same quota in their own answers. At 50 or fewer left the reader stops too, and `checkRepo` notes what it could not read.
- **Tokens.** `githubReaderFromEnv` takes `GITHUB_READ_TOKEN`, else `GITHUB_TOKEN`. The tracker repo belongs to `nst-sdc` and the issues repo does not, and a fine-grained token has one owner, so reading Dependabot alerts will need a second token. With no token at all `checkRepo(undefined, …)` reads nothing and says so.
- **No request has been made against the real GitHub.** The four endpoints, their parameters (`status=completed`, `exclude_pull_requests=true`) and the 403 or 404 for alerts a token may not read are from GitHub's REST docs as remembered.

### Decisions the later tasks rely on

- **`complete: false` means the scope must not look healthy.** When it is false, task 7 passes the scope (`REPO_SCOPE`, `TRACKER_SCOPE`) in the Clerk's `uncheckedScopes`, so open issues are not counted as absent. It is false when a read failed, when there is no token, and when the tracker is down (the periods are then not asked). Dependabot alerts the token may not read are a skip: a note, and `complete` stays true, or the repo's issues would never close.
- **`notes` are not findings.** They say what was skipped or unread, as codes (`pull requests not checked: HTTP 502`). No issue is filed for them. Task 7 should log them and task 8 can show them. There is no `repo-read-failed` or `tracker-read-failed` kind: a token that stopped working shows only in the notes.
- **What counts as a review:** one that was submitted (not `PENDING`), by someone other than the author, and not by an app (`user.type` is `Bot`). An author's replies on their own pull request arrive as reviews, and an automatic review is not the look a person owes. Drafts are left out. The age is counted from `created_at`, also for a pull request that was a draft for a while.
- **One reviews request per waiting pull request**, the oldest 50 per tick (`MAX_REVIEW_LOOKUPS`). More than that is a note. A pull request that was looked at once stays inside the 50, because only older ones leave.
- **CI goes by workflow.** One request for the 100 latest completed runs on `main`. For each workflow the newest one decides. Runs for pull requests and runs of a commit in another repository are left out: a pull request from a student's own `main` has the same branch name. `cancelled` and `skipped` are not failures. All failing workflows make one Finding for the branch.
- **Tracker: four GETs per tick, one after another, no retry.** The Verifier's second look is the retry. When the health check fails nothing else is asked.
- **Only `cachedAt` and `count` are read from the tracker's answer.** `fresh` and `cooldownMs` are ignored. Nothing else of an answer can reach a Finding, a note or a measurement.
- **`tracker-count-drop` needs a history, and nothing saves one yet.** The measurement is `{ period, timestamp, cachedAt, count }`. Task 7 has to save each tick's `measurements` and pass the recent ones back as `context.history`, as for the Site Prober. The rule compares with the newest measurement of the period from before `context.now`, so the Verifier's second look in the same tick does not compare a count with itself.
- **A count drop is seen for one tick.** The next tick compares with the lower count and finds nothing, so the Clerk closes the issue after 3 ticks although the entries are still missing. If the issue should stay open, the rule has to compare with a longer window.
- **A period with no cache gets `tracker-stale` (critical) and no `tracker-count-drop`**, although its count went to zero: it is one problem.
- **The subject carries the repo or the host**, so the Clerk can write a command without knowing the config. For a tracker period it is `tracker/<host>/<period>`, not the bare period. Each period still has its own fingerprint and its own issue. `tracker.url` must be an origin without a path.
- **A dead tunnel now opens up to three issues**: `tunnel-down` or `site-down` from the Site Prober, `tunnel-down` from the Cluster Scout and `tracker-down` from here. Grouping them is the Verifier's or the triage model's job.
- **Nothing in an issue links to the tracker repo.** The pull request number, the run's URL and the repo name are in code, where GitHub makes no link. A link would put a "mentioned" line on the pull request's own page, which is a write on a repo where filing waits for a maintainer's OK. The Reporter must keep to this.
- **Hand-check commands:** `gh pr view`, `gh run list` and `gh api --method GET` for the repo, plain `curl` for the tracker. An issue for a tracker period says that the command is a GET and that a POST to the same path starts a rebuild. The `gh` flags were checked against `gh` 2.104.0 (`--help`), not run.

### Not checked

- **No read has been made against the real tracker or the real GitHub.** The session had no network: a live run of `checkTracker` got `ENOTFOUND` and reported `tracker-down`. The tracker's answers in the tests are the ones written down in the task (18 Dec: `all` and `month` rebuilt 16 Dec 10:46 UTC, `week` rebuilt 18 Dec). Run it once with the network and compare.
- The plan's "summary count equals the roster count" check is not built. The task as given replaced it with the cache checks above, and no GET that returns a roster count is known.

## Task 7: the crew, triage and the main loop (18 Dec 2026)

### What was built

- `src/crew.ts`: `buildCrew(options)` and `crewFromEnv(config, { dryRun })`. One tick is the Omega workflow `night-shift-tick`, run by `runCrashSafe` under the tick's id: `shift-lead → [cluster-scout ‖ site-prober ‖ repo-keeper ‖ data-checker] → verifier → triage → clerk`.
- `src/agents/verifier.ts`: `verifyFindings(candidates, recheck)`. `src/agents/triage.ts`: `groupPullReviews`, `triagePrompt`, `applyTriage`.
- `src/prompts/shift-lead.md` (triage) and `src/prompts/reporter.md` (for task 8).
- `src/history.ts`: measurements and restart counts under `$DATA_DIR/history`. `src/ticks.ts`: the tick in flight and the last tick, under `$DATA_DIR/ticks`. `src/lock.ts`: the file lock. `src/schedule.ts`: slots, quiet hours, report time.
- `src/main.ts`: `node src/main.ts [--config <file>] [--once] [--dry-run]`.
- `src/workflow/runner.ts`: `quarantineCheckpoint`, `pruneCheckpoints`, and `runCrashSafe` no longer throws for a checkpoint it cannot use.
- `src/config.ts`: new `schedule` (`tickMinutes` 30, `timeZone` Asia/Kolkata, `quietHours.start` 22:00, `quietHours.end` 07:00, which is the report time). A cluster may not be named `sites`, `repo` or `tracker`.
- `src/findings.ts`: `Finding.likelyCause` and `Finding.related` (set by triage only), `findingSchema`, `SEVERITIES`.
- `src/agents/clerk.ts`: the kind `pr-review-digest`, and the likely cause in the issue text.

### Who is code and who is a model

| Step | Kind | What it does |
|---|---|---|
| `shift-lead` | tool step (code) | opens the tick: logs the checklist from the config, prunes history older than 7 days |
| the four checks | tool steps (code) | one superstep, so they run at once and share a checkpoint. Each saves its measurements |
| `verifier` | tool step (code) | second look, drop, merge by fingerprint, group pull requests into the digest |
| `triage` | agent step, agent `shift-lead` | the one model call of a tick |
| `clerk` | tool step (code) | checks the model's answer, then `runClerk` |

- **The Verifier has no model and no `AgentSpec`.** The task says only the Verifier drops and the model may not, so the Verifier is code. The crew's agents with a model are the Shift Lead and the Reporter (`crewAgents`). **The Reporter has a prompt and no step**: task 8 adds the step. Adding it changes the graph, see below.
- The model's id is `night-shift` (`MODEL_ID`) in every process. `modelFromEnv` builds `chatCompletionsModel` from `MODEL_BASE_URL`, `MODEL_NAME`, optional `MODEL_API_KEY` and `MODEL_TIMEOUT_SECONDS` (120). Without the URL or the name there is no model and the `triage` step is skipped.

### Omega, as observed (1.5.0)

- **A tool step is `toolStep(id, tool({ name, description, inputSchema, execute }))`**, with the tools registered in `new ToolRegistry()` on the runtime. The tool's return value is at `nodes.<id>.content` in the run's state, and the run's output is the last step's tool result (`{ id, name, ok, content, metadata }`). The input the tool gets has an extra `callId` key.
- **`inputFrom: "nodes"` gives a step every finished step's output.** The Verifier and the Clerk read what they need from it and check it with zod. `inputFrom: "input"` gives the workflow input.
- **With `edges`, `defineWorkflow` adds no input or output step.** Add `inputStep("input")` and `outputStep("final")` yourself.
- **Several edges out of one step run their targets in one superstep**, and a step with several incoming edges from that superstep runs once.
- **A branch edge with `condition: { path: "output.content.askModel", equals: true }` and a `fallback` edge** skip the `triage` step when there is nothing to triage or no model. A quiet tick makes no model call.
- **`onError: () => ({ goto: ["clerk"] })` on the agent step** makes a failed model call a finished step: `nodes.triage` is then `{ error: { nodeId, kind, attempts, name } }` with no `content`, and the run goes on. The handler is a function, so it is only in a workflow built in code.
- **`journal: false` on the runner** turns off the `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning. Without a journal a tool step in flight at a kill runs again on resume, which is what every step here is written for.
- **The runtime retries a failed model call three more times, 2 to 20 s apart** (`modelRetry`). A closed port cost one tick 9.5 s in a trial. It is set to `false`; the provider tries once more (`retry: { maxRetries: 1 }`), then the tick goes on untriaged.
- **A resume under a graph with a step removed throws a plain `Error`** (`references unknown workflow node`), not `WorkflowGraphChangedError`. A changed step config throws `WorkflowGraphChangedError`, and `runCrashSafe` then moves the checkpoint aside and starts afresh. The plain `Error` is not caught there: the loop in `main.ts` logs `tick.crashed`, ends the tick as failed and starts a new one in the next slot. With `--once` it exits 1.

### The Verifier

- One second look per scope that has a candidate, all scopes at once, with the tick's `now` and the same history. The second look saves nothing.
- Sites: only the URLs with a candidate are asked again (a `tls/<host>` candidate asks every URL of that host). The tracker gets four more GETs only when it has a candidate.
- A Finding that both looks show is filed as the second look saw it. One that a complete second look does not show is dropped (`not-reproduced`). One that an incomplete second look does not show is dropped too (`unconfirmed`) and its scope is unchecked.
- A Finding that only the second look shows is not filed: the next tick makes it a candidate. A problem that starts between the looks is therefore one tick late.
- **`uncheckedScopes` for the Clerk** is every scope whose first look or second look was not complete: a check with `complete: false`, a cluster look with `cluster-unreachable` or `cluster-read-failed`, a check or second look that threw. Tested: an issue stays open over four ticks in which its scope could not be read.

### Triage

- **The digest is made by code**, after the Verifier: kind `pr-review-digest`, scope `repo`, subject `<owner>/<repo>`, one line per pull request (the oldest 10 in full, the rest by number). Its fingerprint does not change while pull requests come and go. Issues that earlier ticks opened per pull request are closed by the Clerk after 3 ticks, as absent.
- **The model sees** `{"findings":[{fingerprint, scope, kind, severity, subject, detail}]}` (detail on one line, cut at 400 characters) and must answer `{"findings":[{fingerprint, severity, likelyCause?, related?}]}`.
- **`applyTriage` throws the whole answer away** when it is not JSON, has another shape, names a fingerprint that was not given (an added Finding or a changed fingerprint), names one twice, leaves one out, moves a severity by two steps, or links to a Finding that is not there. The tick then files the Findings untriaged and logs `triage.rejected` with the reason. `triage.unavailable` is the model giving no answer, `triage.skipped` is the model not asked.
- Only `severity`, `likelyCause` and `related` are taken from the answer. A link is made to hold both ways. The cause is one line of at most 200 characters with e-mail addresses removed.
- More than 40 Findings are not sent to the model.
- **The likely cause is not part of `detail`.** The Clerk shows it in its own code block, marked as a guess. A changed cause rewrites the issue and never makes a comment, because the comment signature is of the detail alone. A related problem is shown by title, and by issue number from the next tick on.
- **A severity the model moves does make a comment**, as any severity change does. A model that moves the same Finding up in one tick and not in the next would comment on every tick. Temperature is 0 to keep it steady. If it is still noisy, keep the last triaged severity per fingerprint and require two ticks in a row.

### History, ticks, checkpoints, lock

- **History** is `$DATA_DIR/history/{sites,tracker,restarts}/YYYY-MM-DD.jsonl`, one appended line per tick (per tick and cluster for restarts). A tick that runs twice adds a second line and the later one wins. A line cut by a kill is skipped. The checks get everything of the last 7 days from before the tick's `now`, so a resumed tick does not read its own measurements. Pruning deletes day files whose day ended more than 7 days ago.
- **`restartsAnHourAgo`** is the snapshot nearest to one hour before `now` among those 50 to 90 minutes old. With 30-minute ticks that is the one two ticks back. After a gap there is none and the rule covers young pods only, as before.
- **The tick's id and time** are in `$DATA_DIR/ticks/current.json` before the first step. The id is `tick-<time to the second>`, for example `tick-2026-12-19T20-30-00Z`. A process that starts while that file is there continues the tick if it is younger than one tick interval, and gives it up for a new one otherwise (`tick.abandoned`). `ticks/last.json` holds the last tick that ended.
- **Checkpoints**: after every tick, all but the newest 10 checkpoint files of other runs are deleted, and `checkpoints/bad` is thinned to 10. A checkpoint that cannot be parsed, is not a checkpoint, belongs to another run or cannot be read is moved to `checkpoints/bad/<runId>.<time>.json`, `checkpoint.quarantined` is logged, and the run starts from its first step. The Clerk's keys carry the tick id, so the fresh start opens nothing twice (tested).
- **The lock** is `$DATA_DIR/night-shift.lock`, created with `wx` and touched every 5 s. It is taken over at once when its holder is a dead process on the same host or has this process's own pid, and after 20 s without a touch otherwise. A new pod after a `SIGKILL` has another host name, so it waits up to about 20 s. `SIGTERM` releases the lock at once. A process that waited 25 s for a live holder exits 1.
- **The loop** runs a tick at start, then one at every slot start (the hour and the half hour). One tick per slot: a restart right after a finished tick waits for the next slot, unless a tick is unfinished. A tick that failed is over; the next slot starts a new one. `--once` always runs a tick.
- **Quiet hours and the report**: `reportDue` is true for the first tick at or after `quietHours.end` in `timeZone`. `main.ts` logs `report.due` for it and does nothing else yet. `inQuietHours` is in the `tick.opened` line. Task 8 hooks the Reporter to `report.due`.

### The crash test

`test/workflow/crash.test.ts` now also runs `src/main.ts --once` in a child process over the fake world (`test/helpers/fake-world.ts`, `test/workflow/tick-fixture.ts`), kills it with `SIGKILL` while the Verifier's second look is in flight, and starts it again. It asserts the resume line `resumed from checkpoint <id> at step verifier`, the same tick id and time, that the four checks ran once and the Verifier twice, and that each of the five problems has one issue after the resume, after a second tick in the same slot and after the next slot's tick.

### Not checked

- **No call was made to a real model.** The session had no network. `chatCompletionsModel` against Ollama, qwen2.5:7b's answers to the prompt and the 120 s timeout are untried. Watch `triage.*` in the run log on the first live ticks.
- The one live run in this session was `--once --dry-run` with `config/example.yaml` and no network: every scope came back unread or down, and six issues were logged as `clerk.dry_run`.
- `src/workflow/spike.ts` is still there, for the runner's own tests and the README's demo by hand. The crew does not use it.
- A checkpoint holds every step's input and output. With `inputFrom: "nodes"` the Findings of a tick are in it about three times. Fine for tens of Findings.

## Task 8: the morning report (18 Dec 2026)

### What was built

- `src/agents/reporter.ts`: `gatherFacts`, `summaryPrompt`, `plainSummary`, `checkSummary`, `renderReport`, `runReporter`, the due-report state (`scheduleReport`, `pendingReport`, `reportNow`, `fileReporterStore`) and the markers `MORNING_REPORT_MARKER` and `reportMarker(date)`.
- `src/crew.ts`: `Crew.runReport(request, { preview? })` and the Reporter's own workflow `night-shift-report` (one agent step, `summary`).
- `src/main.ts`: the report is scheduled and run after the tick that makes it due, and `--report-now`.
- `src/tools/github.ts`: a seventh route, `listComments` (GET), and `listComments(number, { since })`.
- `src/agents/clerk.ts`: the state file keeps `title`, `severity` and `since` of each open issue. `NIGHT_SHIFT_LABEL_SPEC` is exported.
- `src/history.ts`: `sitesBetween(from, to)` and `trackerBetween(from, to)`. `src/log.ts`: `readRunLog(dataDir, from, to)`.
- `src/prompts/reporter.md` is rewritten: the model writes the summary only.
- `test/morning-report.test.ts` runs a whole night through the real `main` and the real crew over the fake world. The report it ends with is the snapshot `test/__snapshots__/morning-report.md`.

### Where each fact comes from

| In the report | From | How |
|---|---|---|
| ticks run, done, failed, not finished | run log | every tick id with a `tick.*` line whose `now` is in the window. Done: it has `tick.finished`. Failed: `tick.failed` or `tick.crashed` |
| resumes after a crash | run log | `tick.resuming` lines: a process picked up a tick another one had left |
| Verifier drops, triage counts, Clerk trouble | run log | `dropped`, `triage.status` and `clerk` of each `tick.finished` |
| model triage on or off | run log | `triage` of the last `tick.opened` |
| ticks read OK per cluster | run log | finished ticks without the cluster in `uncheckedScopes`, over all ticks of the window |
| uptime and p95 latency per URL | history `sites` | `ok` probes over all probes; the p95 (nearest rank) of the `ok` probes' latency |
| cache age per period | history `tracker` | `cachedAt` of the last measurement in the window, as an age at the window's end |
| needs a human | the Clerk's state file | open issues with severity critical or warning: title, link, `since`, and the absent count |
| fixed itself | run log | a `clerk.issue_created` and a `clerk.issue_closed` with reason `absent` for the same issue, both in the window |

- **A tick belongs to the window by its own time, not by when a line was written.** The window is `from < now <= to`. The other lines belong by their `tickId`. `readRunLog` reads the day files from the day before `from` to the day after `to`.
- **`main` now gives the run log its own clock** (`options.clock`). In production that is the wall clock, as before. In tests the day file of a line is then the day of its tick, which the Reporter relies on.
- **The window** is the end of the last finished report to the time of the tick that is due. With no earlier report it is the last 12 hours. It never reaches further back than the 7 days of history.
- **After a dry-run night there are no issues**, and the Clerk keeps no state. *Needs a human* is then the last finished tick's critical and warning findings, with the titles from its `clerk.dry_run` lines, no links, and `since` as the first tick of the window that saw the problem. The report says so under the list. The same happens when the Clerk's state file is missing or unusable.
- **An issue whose severity the state does not know is left out** of *Needs a human*. That is an open issue whose hidden state line was edited away and whose problem is absent. Severity `info` is never listed.
- **`not seen in the last N ticks`** on a line means the problem was absent in the last ticks and the Clerk has not closed the issue yet (it closes at 3).
- **Uptime is cut to one decimal, never rounded up**: 299 of 300 probes is 99.6%, not 99.7%, and nothing under 100 reads as 100.

### The model's part

- The model gets `summaryPrompt(facts)`: compact JSON with the counts, the titles, and times already in the schedule's zone (`19 Dec, 22:30`). It holds no ISO time stamp, so that few numbers pass the check by accident.
- `checkSummary` rejects an answer that is empty, longer than 500 characters, not plain sentences (a heading, a list, a table, a code span, a link, an HTML comment), that holds `@`, `http` or `www.`, or that mentions a number that is not in the prompt. Numbers are compared in one spelling: `1,290` is `1290`, `97.9%` is `97.9`, the words two to twelve are digits, and a time of day (`07:00`) is one token, so its hour is not a count.
- **What the check cannot see:** a number that is wrong but happens to be another fact (the issue number 3 used as a count), the word "one", and a name the model makes up that has no `@` in it. The model is shown no name, login or detail, and its temperature is 0. The lists and the table are the record, and code writes them.
- A rejected answer is logged as `reporter.summary_rejected` with the reason and without the text.
- The model is asked through a one-step Omega workflow, with no checkpoint. A model that fails makes the step fail, `run` returns `failed` without throwing, and the summary is written by code (`reporter.model_failed`, `reporter.summary_unavailable`).
- **Omega:** `agentStep(id, agent, { input: "{{input.prompt}}" })` reads the workflow input, and the run's `output` is then `{ content: <the model's text> }`.

### Posting, and running twice

- **The Reporter is not a step of the tick.** The report is about many ticks, and the tick that is due logs its own `tick.finished` only after its workflow ends. So `main` runs the Reporter after the tick. The tick's graph did not change: no `WorkflowGraphChangedError` on the deploy that brings task 8.
- **Due is written down before the tick is recorded as over**: `scheduleReport` saves `pending` in `$DATA_DIR/reporter/state.json`, then `ticks/last.json` is written, then the Reporter runs. A process that dies in between finds `pending` at its next start and runs the report before its first tick, or after it when a tick is unfinished.
- **The file is the report.** `reports/YYYY-MM-DD.md` is written once (tmp file, flush, rename). A later run for the same date posts that file as it is and does not ask the model again, so the file and the comment cannot differ.
- **The comment is found by its last line**, `<!-- night-shift:report YYYY-MM-DD -->`. Before posting, the Reporter lists the issue's comments since the window's start and posts nothing when one has that line. This is why the client got `listComments`: the Clerk's trick with the comment count would lose a report whenever a person commented in between.
- **The issue** is the oldest open `night-shift` issue whose body has `<!-- night-shift:morning-report -->`. The Clerk ignores it, because it has no fingerprint line. When none is open, the Reporter creates one (after making sure the label exists) and remembers its number in `pending`, for a re-run that lists before GitHub shows the new issue. A closed report issue is not found: the next report opens a new one, and the issue's text says so.
- **Pinning is by hand.** REST has no call for it. The issue's text asks for it.
- **GitHub down:** the outcome is `not-posted`, `pending` stays, and the report is tried again after every tick and at every start. A newer date's report replaces an older pending one, and its window starts at the last report that was finished, so no night is left out.
- **Writes per report:** at most three (label, issue, comment), usually one.
- What is still possible: two comments for one date when the first was posted, the process was killed before it was recorded, and GitHub's list on the re-run did not show the comment yet.

### `--report-now`

- `node src/main.ts --report-now --dry-run` prints a report for the last 12 hours and logs it as `reporter.dry_run`. It takes no lock and runs no tick, so it works with `kubectl exec` next to the running loop.
- **It never posts and writes no file, with or without `--dry-run`.** There is one comment and one file per date: a report on demand at 02:00 would take the place of the morning report at 07:00.
- It asks the model when one is configured. Without `MODEL_BASE_URL` and `MODEL_NAME` the summary is code's.

### Hard limits

- **4, no personal data:** the report takes titles, hosts, cluster and period names, counts and times. It never reads a finding's `detail` or `likelyCause`. E-mail addresses are removed from titles. A namespace or pod named after a student would still show in a title, as it does in the issue itself.
- **2, issues and comments only:** nothing links to the tracker repo. Titles are in code spans, so GitHub makes no reference or mention out of them, and the only links are to issues of the issues repo.
- **The agents never push.** `reports/` is under `$DATA_DIR`, which is not in the repo. To keep a report as evidence, copy it out of the pod by hand.

### Not checked

- **No request was made to the real GitHub or to a real model.** `GET /repos/{owner}/{repo}/issues/{number}/comments` with `since`, `per_page` and `page` is from GitHub's REST docs as remembered. qwen2.5:7b's summary is untried: watch `reporter.summary_rejected` on the first mornings. If it is rejected most days, the usual cause will be a number it computed itself.
- The fake GitHub ignores `since`: its comments carry no time.
- The latencies in the snapshot (p95 480 ms for a site that answers in 150 to 240 ms) come from the fake world's one clock for three probes that run at once. They are stable, not realistic.

## Task 10a: tracker diagnostics (19 Dec 2026)

### What was built

- `src/tools/k8s.ts`: `listDeployments`, `listCronJobs`, `listJobs` and `readLogSignals` on `ClusterReader`, over `AppsV1Api`, `BatchV1Api` and two more `CoreV1Api` calls (`listNamespacedPod`, `readNamespacedPodLog`).
- `src/checks/cluster.ts`: `checkOomKills`, `checkDeployments`, `checkCronJobs`, `checkLogSignals`, and `scoutCluster` reads what they need.
- `src/tools/github-read.ts`: two more GET routes, `listRunJobs(runId)` and `readJobLog(jobId)`, and `jobLogEvidence(text)`. `src/tools/github-transport.ts`: a call can ask for the answer as text.
- `src/checks/repo.ts`: `classifyRefreshFailure`, `runsOfWorkflow`, `refreshFailingFinding`, `scheduleGapFinding`, and `checkRepo` takes `context.refreshWorkflow`.
- `src/config.ts`: a new `diagnostics` section and the threshold `cronStaleMinutes` (60). `src/crew.ts`: `diagnosticsOf(diagnostics, cluster)` hands each cluster its part.
- `src/agents/clerk.ts`: words, titles and hand-check commands for the new kinds.
- Fixtures: `test/fixtures/cluster/{deployments,cronjobs,jobs,pods-cronjob,pods-oom}.json`, `tracker.log`, and `test/fixtures/repo/job-log-*.txt`.

| Kind | Severity | Scope | Subject | Fires when |
|---|---|---|---|---|
| `oom-killed` | warning | cluster | workload | a container's `lastState.terminated` (or `state.terminated`) has reason `OOMKilled` or exit code 137, and `finishedAt` is within the last 6 h |
| `deployment-degraded` | warning, critical when none is available | cluster | `deployment/<ns>/<name>` | `status.availableReplicas` is under `spec.replicas` |
| `refresh-cycle-stopped` | warning | cluster | `cronjob/<ns>/<name>` | a watched CronJob is suspended, or its `lastSuccessfulTime` is more than `cronStaleMinutes` old |
| `github-rate-limited`, `store-write-failing`, or any configured name | warning | cluster | `logs/<ns>/<label selector>` | at least one log line of the selector's pods holds one of the signal's patterns |
| `refresh-trigger-failing` | warning | `repo` | `workflow/<owner>/<repo>/<workflow name>` | the latest completed run of the configured workflow ended in `failure`, `timed_out` or `startup_failure` |
| `refresh-schedule-gap` | info | `repo` | `workflow/<owner>/<repo>/<workflow name>` | the newest run with event `schedule` and conclusion `success` started more than 2 h ago, or the list holds none |

### The config

```yaml
diagnostics:
  cronJobs: [{ cluster: pune, namespace: opensource-tracker, name: opensource-tracker-refresh }]
  logs:
    selectors: [{ cluster: pune, namespace: opensource-tracker, labelSelector: app=opensource-tracker }]
    patterns: { github-rate-limited: [...], store-write-failing: [...] }
  refreshWorkflow: Incremental Cache Refresh
```

- Every key has a default: the values above without `cluster`. **`cluster` is optional and changes one thing.** An entry that names a cluster is used for that cluster alone, and a CronJob that is not found there is a `refresh-cycle-stopped` finding (`the CronJob is not in the cluster`). An entry without one is looked for in every cluster and a CronJob that is missing is skipped: Rishihood has no tracker namespace. `config/example.yaml` names `pune`. A name that is not in `clusters` is a config error.
- `cronJobs: []`, `logs.selectors: []` or `logs.patterns: {}` turn that read off: no request is made. `refreshWorkflow: null` turns the two workflow checks off.
- **`logs.patterns` given in the config replace the defaults**, they are not merged. A pattern is a piece of text, not a regular expression, and is matched whatever the case. It needs 3 characters or more. The name of a signal becomes the Finding's kind: do not name one after another check's kind.
- `labelSelector` takes equality selectors only (`app=x`, `a/b=x,c=y`), no `!=` and no set expressions.
- The 6 h of `oom-killed`, the 30 min and 2000 lines of a log read and the 2 h of `refresh-schedule-gap` are constants (`OOM_WINDOW_MS`, `LOG_WINDOW_SECONDS`, `MAX_LOG_TAIL_LINES`, `REFRESH_GAP_HOURS`), not config.

### Cluster Scout

- **More requests per cluster and tick, and the same again for the Verifier's second look:** one list of Deployments always; one list of CronJobs and one of Jobs only when the cluster has a watched CronJob; per log selector one pod list and one log GET per container.
- **`oom-killed` looks at every pod**, also a Ready one, a tunnel pod and a pod in phase `Failed`: the kill says the limit is too low, whatever the pod does now. A kill without `finishedAt` is skipped. One Finding per workload, about its newest kill. A crash-looping pod that was OOM-killed gets `pod-crashloop` and `oom-killed`: task 10b links them.
- **`deployment-degraded` has no grace time.** A rollout with `maxUnavailable` over 0 shows fewer available replicas for a moment, and the Verifier's second look comes seconds later. If that files issues on every deploy, skip a Deployment whose `Progressing` condition has reason `ReplicaSetUpdated`. A cloudflared Deployment that is degraded gets `tunnel-down` (from its pods) and `deployment-degraded`.
- **`refresh-cycle-stopped`:** a CronJob that never succeeded is counted from its `creationTimestamp`. The reason is read from the newest pod of the newest Job that the CronJob owns (by `ownerReferences`, newest by `status.startTime`): `ImagePullBackOff (image …)`, else `<reason>, exit code N` of a container that ended with an error, else `Pending: <why>`, else what a container waits for, else the pod's phase. A suspended CronJob gets no Job reason. When the Jobs or the pods could not be read the detail says so, and a watched CronJob is not called missing when the CronJob list could not be read.
- A watched CronJob with a schedule slower than `cronStaleMinutes` (a daily one) fires every tick. The rule is made for the 15-minute refresh.
- **`scoutCluster` counts its reads.** `cluster-unreachable` and the critical `cluster-read-failed` now mean "every read that was made failed", not "five failed". A failed log read is in the list as `logs of <ns>/<selector>: HTTP 403` and makes the scope unchecked, like any other read.
- **Known and not changed here:** a pod of a CronJob's Job still has the subject `job/<ns>/<job name>`, and the Job's name has the schedule time in it. An `image-pull` finding for the refresh CronJob's pod therefore gets a new fingerprint, and a new issue, with every Job. `refresh-cycle-stopped` is the stable finding for that problem. Filing the pod's finding under `cronjob/<ns>/<name>` needs the Jobs list in `workloadSubject`, which is a change to task 3's fingerprints.

### Log signals

- **No log line leaves `src/tools/k8s.ts`.** `readLogSignals` reads each container's log, counts inside the module (`tallyLog`) and returns `{ pods, containers, unread, lines, signals: [{ name, count, firstAt?, lastAt? }] }`. There is no reader method that returns log text, so a check, a Finding, the run log and a checkpoint cannot hold one. The test reads a fixture log with made-up student logins and asserts none of it is in what comes back.
- The request is `readNamespacedPodLog({ name, namespace, container, sinceSeconds: 1800, tailLines: 2000, timestamps: true })`: one GET per container, never `follow` or `previous`. `tailLines` over 2000 is cut to 2000. At most 20 containers per selector are read, in name order; the rest count as `unread`.
- **The 30 minutes are the API server's, not the tick's `now`.** A tick that is resumed minutes later reads a later window. The Verifier's second look reads the same window seconds later, so it confirms a signal and does not filter one.
- `firstAt` and `lastAt` are the kubelet's time stamps (`timestamps: true`). A line without one is counted and moves no time. A line that holds two patterns of one signal counts once.
- HTTP 400 (container not started) and 404 (pod gone) on a log are a skip. Any other failure rejects the read. The built-in `view` ClusterRole has `get` on `pods/log`; on a cluster where it does not, every tick gets a `cluster-read-failed` warning for the logs.
- **A signal fires from one line.** One `other side closed` in 30 minutes is a Finding, and the issue closes three ticks after the last line. If that is too noisy, give the rule a minimum count.
- Only the current container's log is read. What a container wrote before an OOM kill is in the previous log and is not counted.

### The read-only guards

- **k8s** (`test/tools/k8s.test.ts`): the list of client calls is now spelled out, eleven in source order, and exactly one of them is not a `list…`: `core.readNamespacedPodLog`. A twelfth call, or a second read, fails the test. The write-verb and Secret patterns are unchanged, and they still apply to comments. A new test checks the arguments of the log call (no `follow`, no `previous`) and the two limits.
- **GitHub reader** (`test/tools/github-read.test.ts`): six routes, six `GET` literals. `logs` left the list of forbidden path words; in its place every path ending in `/logs` must equal `/repos/{owner}/{repo}/actions/jobs/{number}/logs`, once. The logs of a whole run (which can also be removed over that path) stay out.
- **The issue client gained nothing.** `github.ts` still has its seven routes. The transport's new `text` option only changes how a 200 answer is read.

### Refresh workflow

- **The runs are read once.** `checkRepo` hands the list it read for `ci-failing` (100 latest completed runs on `main`) to the refresh rules. A workflow run is counted when it is completed, in our repo and not for a pull request, and its name equals `refreshWorkflow` without regard to case.
- **Two more GETs, only when the latest run failed:** the jobs of that run (`filter=latest`), then the log of its first failed job. The Verifier's second look repeats them.
- **`jobLogEvidence` returns `{ httpCodes, cloudflare1033 }` and nothing else**, from the last 256 KiB of the log. Codes come from `returned error: NNN` (what `curl --fail` prints), from status lines (`HTTP/2 530`) and from printed statuses (`http_code=502`, `status code: 500`); only 400 to 599 are kept. The log's text stays in `github-read.ts`, as a pod's does in `k8s.ts`.
- **Classification** (`classifyRefreshFailure`): a 530 anywhere, or Cloudflare's 1033, is `tunnel down`. Otherwise the last code decides: 401 or 403 is `CRON_SECRET or auth`, any other 5xx is `app error`, everything else (a 404, a 429, a curl timeout, no code) is `unknown`. The Finding's detail holds those words and `HTTP <code>`.
- A log the token may not read (403, 404) or that GitHub no longer keeps (410) is a skip: the Finding is filed with cause `unknown`, a note says why, and `complete` stays true. A jobs or log read that fails another way is a note and `complete: false`.
- A change of cause changes the words of the detail, so the Clerk comments on the issue (tunnel down, then auth).
- **`refresh-schedule-gap` will be open most of the time**, because GitHub runs the `*/15` schedule every 3 to 6 h. It is `info`, so the morning report does not list it. A run started by hand (`workflow_dispatch`) does not close the gap.
- No run of the workflow among the listed runs is a note, not a finding: the name may be wrong.
- `ci-failing` still names the same failed workflow. One failed refresh run is now two issues (`ci-failing` and `refresh-trigger-failing`) until task 10b links them.
- **Token:** reading a job's log needs `Actions: read` on the tracker repo for a fine-grained token. Without it the cause is `unknown` and the note says HTTP 403.

### The fake world

- `fakeWorld()` and `WORLD_CONFIG` set `diagnostics.refreshWorkflow: null`, and the fake cluster has no Deployment, no CronJob and quiet logs. So the night of the loop, report and crash tests is still five problems. `fakeWorld({ diagnostics })` turns the checks on: `test/crew.test.ts` runs a tick with all six new findings.
- With the default config the fake night would have two more Findings (`refresh-trigger-failing`, `refresh-schedule-gap`), and so will the real one.

### Not checked

- **No request was made to a real cluster or to the real GitHub.** The batch and apps lists and the pod log are tested through the real `@kubernetes/client-node` against a local HTTP server that plays the API (the log as `text/plain`), and every request there is a GET.
- `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs` and `GET …/actions/jobs/{job_id}/logs` are from GitHub's REST docs as remembered. The log route answers with a redirect to a short-lived URL on another host. The global `fetch` follows it and, per the fetch standard, does not send the `authorization` header to the other host. That was not watched on the wire.
- The job log fixtures are written from the task's description (`curl: (22) The requested URL returned error: 530`), not captured. The tracker's log lines in `tracker.log` are made up around the messages the task quotes.
- `gh run list --workflow … --event schedule` in the issue text was checked against `gh` 2.104.0 (`--help`), not run.
