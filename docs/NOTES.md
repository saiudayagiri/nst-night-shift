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
