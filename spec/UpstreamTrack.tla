---- MODULE UpstreamTrack ----
EXTENDS Naturals

CONSTANTS
  MaxCrashes,
  ReListBeforeCreate,
  RepairMissingLabel

VARIABLES
  upstreamTag,      \* 1 = RC published, 2 = final published
  issueCount,       \* count of non-PR bot issues titled "Track MCP <rev>" (0..2)
  issueTag,         \* tag recorded in marker comment (0 = none, 1 = RC, 2 = final)
  issueOpen,        \* TRUE if issue state is open
  labeled,          \* TRUE if mcp-upstream label is currently attached
  phase,            \* lifecycle state of track-upstream reconciler
  targetTag,        \* upstream tag observed by the active run
  cachedCount,      \* 0 when run believes no issue exists, 1 when run found an issue
  crashesLeft,      \* finite fault/timeout budget for bounded checking
  emittedFinal      \* TRUE once final stage fired the labeled event

vars == <<upstreamTag, issueCount, issueTag, issueOpen, labeled,
          phase, targetTag, cachedCount, crashesLeft, emittedFinal>>

Phases == {"idle", "creating", "createUnknown", "updating_unlabeled", "updating_patched", "done"}

Init ==
  /\ upstreamTag = 1
  /\ issueCount = 0
  /\ issueTag = 0
  /\ issueOpen = FALSE
  /\ labeled = FALSE
  /\ phase = "idle"
  /\ targetTag = 0
  /\ cachedCount = 0
  /\ crashesLeft = MaxCrashes
  /\ emittedFinal = FALSE

\* Upstream publishes the final revision after RC.
PublishFinal ==
  /\ upstreamTag = 1
  /\ upstreamTag' = 2
  /\ phase' = IF phase = "done" THEN "idle" ELSE phase
  /\ UNCHANGED <<issueCount, issueTag, issueOpen, labeled, targetTag, cachedCount, crashesLeft, emittedFinal>>

\* Maintainer closes an existing issue at its current tag (no new tag yet).
\* Reconciler keeps it closed at the same tag unless label repair is triggered on an open issue.
MaintainerCloseAndReopen ==
  /\ phase = "idle"
  /\ issueCount = 1
  /\ issueOpen = TRUE
  /\ issueTag = upstreamTag
  /\ labeled = TRUE
  /\ issueOpen' = FALSE
  /\ labeled' = FALSE
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, phase, targetTag, cachedCount, crashesLeft, emittedFinal>>

\* Start a run when the run believes no issue exists (cachedCount = 0).
StartCreate ==
  /\ phase = "idle"
  /\ cachedCount = 0
  /\ phase' = "creating"
  /\ targetTag' = upstreamTag
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, labeled, cachedCount, crashesLeft, emittedFinal>>

\* POST /issues succeeds and caller receives the response.
CreateOk ==
  /\ phase = "creating"
  /\ issueCount' = IF issueCount < 2 THEN issueCount + 1 ELSE issueCount
  /\ issueTag' = targetTag
  /\ issueOpen' = TRUE
  /\ labeled' = TRUE
  /\ emittedFinal' = IF targetTag = 2 THEN TRUE ELSE emittedFinal
  /\ phase' = "idle"
  /\ cachedCount' = 1
  /\ UNCHANGED <<upstreamTag, targetTag, crashesLeft>>

\* POST /issues commits on GitHub, then times out before caller reads the response.
CreateTimeoutAfterCommit ==
  /\ phase = "creating"
  /\ crashesLeft > 0
  /\ issueCount' = IF issueCount < 2 THEN issueCount + 1 ELSE issueCount
  /\ issueTag' = targetTag
  /\ issueOpen' = TRUE
  /\ labeled' = TRUE
  /\ emittedFinal' = IF targetTag = 2 THEN TRUE ELSE emittedFinal
  /\ phase' = "createUnknown"
  /\ cachedCount' = 0
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<upstreamTag, targetTag>>

\* Recover from createTimeoutAfterCommit.
\* With ReListBeforeCreate = TRUE, re-list reconciles by revision title instead of creating again.
\* With ReListBeforeCreate = FALSE, blind retry skips re-list and risks duplicate creation.
RetryAfterCreateTimeout ==
  /\ phase = "createUnknown"
  /\ IF ReListBeforeCreate
       THEN /\ cachedCount' = IF issueCount > 0 THEN 1 ELSE 0
            /\ phase' = "idle"
            /\ UNCHANGED <<issueCount, issueTag, issueOpen, labeled, emittedFinal>>
       ELSE /\ issueCount' = IF issueCount < 2 THEN issueCount + 1 ELSE issueCount
            /\ issueTag' = targetTag
            /\ issueOpen' = TRUE
            /\ labeled' = TRUE
            /\ emittedFinal' = IF targetTag = 2 THEN TRUE ELSE emittedFinal
            /\ phase' = "idle"
            /\ cachedCount' = 1
  /\ UNCHANGED <<upstreamTag, targetTag, crashesLeft>>

\* Start safe update sequence when an issue is observed and upstream tag advanced.
StartNewTagUpdate ==
  /\ phase = "idle"
  /\ cachedCount = 1
  /\ issueCount = 1
  /\ issueTag < upstreamTag
  /\ targetTag' = upstreamTag
  /\ cachedCount' = 1
  /\ IF labeled
       THEN /\ labeled' = FALSE
            /\ phase' = "updating_unlabeled"
       ELSE /\ phase' = "updating_unlabeled"
            /\ UNCHANGED labeled
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, crashesLeft, emittedFinal>>

\* Step 2 of safe update: PATCH body/marker and reopen if closed.
PatchIssue ==
  /\ phase = "updating_unlabeled"
  /\ issueTag' = targetTag
  /\ issueOpen' = TRUE
  /\ phase' = "updating_patched"
  /\ UNCHANGED <<upstreamTag, issueCount, labeled, targetTag, cachedCount, crashesLeft, emittedFinal>>

\* Crash after PATCH before POST label (leaves issueTag = targetTag, labeled = FALSE).
CrashBeforeLabelAdd ==
  /\ phase = "updating_patched"
  /\ crashesLeft > 0
  /\ phase' = "idle"
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, labeled, targetTag, cachedCount, emittedFinal>>

\* Step 3 of safe update: POST mcp-upstream label.
AddLabel ==
  /\ phase = "updating_patched"
  /\ labeled' = TRUE
  /\ emittedFinal' = IF issueTag = 2 THEN TRUE ELSE emittedFinal
  /\ phase' = "idle"
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, targetTag, cachedCount, crashesLeft>>

\* Repair an open issue whose label was dropped by an earlier failed run.
RepairLabel ==
  /\ phase = "idle"
  /\ cachedCount = 1
  /\ issueCount = 1
  /\ issueOpen = TRUE
  /\ issueTag = upstreamTag
  /\ ~labeled
  /\ RepairMissingLabel
  /\ labeled' = TRUE
  /\ emittedFinal' = IF issueTag = 2 THEN TRUE ELSE emittedFinal
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, phase, targetTag, cachedCount, crashesLeft>>

\* Planner sees no owed work and completes the run.
\* When RepairMissingLabel = FALSE, it misses an unlabeled open issue at the same tag.
FinishNoop ==
  /\ phase = "idle"
  /\ cachedCount = 1
  /\ issueCount = 1
  /\ issueTag = upstreamTag
  /\ (issueOpen = FALSE \/ labeled = TRUE \/ ~RepairMissingLabel)
  /\ phase' = "done"
  /\ UNCHANGED <<upstreamTag, issueCount, issueTag, issueOpen, labeled, targetTag, cachedCount, crashesLeft, emittedFinal>>

\* Re-run after done stays idle only when state is already converged (no deadlock in TLC/tla-ts).
Quiesce ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ PublishFinal
  \/ MaintainerCloseAndReopen
  \/ StartCreate
  \/ CreateOk
  \/ CreateTimeoutAfterCommit
  \/ RetryAfterCreateTimeout
  \/ StartNewTagUpdate
  \/ PatchIssue
  \/ CrashBeforeLabelAdd
  \/ AddLabel
  \/ RepairLabel
  \/ FinishNoop
  \/ Quiesce

Spec == Init /\ [][Next]_vars

LiveSpec ==
  /\ Spec
  /\ WF_vars(StartCreate)
  /\ WF_vars(CreateOk)
  /\ WF_vars(RetryAfterCreateTimeout)
  /\ WF_vars(StartNewTagUpdate)
  /\ WF_vars(PatchIssue)
  /\ WF_vars(AddLabel)
  /\ WF_vars(RepairLabel)
  /\ WF_vars(FinishNoop)

TypeOK ==
  /\ upstreamTag \in 1..2
  /\ issueCount \in 0..2
  /\ issueTag \in 0..2
  /\ issueOpen \in BOOLEAN
  /\ labeled \in BOOLEAN
  /\ phase \in Phases
  /\ targetTag \in 0..2
  /\ cachedCount \in 0..1
  /\ crashesLeft \in 0..MaxCrashes
  /\ emittedFinal \in BOOLEAN

\* Invariant 1: never create duplicate tracking issues for one revision.
AtMostOneIssue == issueCount <= 1

\* Invariant 2: a run may only report done for an open issue when it has the label at the current tag.
CurrentStageLabeled ==
  (phase = "done" /\ issueOpen) => (issueCount = 1 /\ issueTag = upstreamTag /\ labeled)

\* Invariant 3: the issue marker never moves ahead of the published upstream tag.
ValidStageMarker == issueTag <= upstreamTag

\* Liveness: every open issue eventually converges to exactly one labeled issue at the current upstream tag.
EventuallyConverged ==
  <>[] (issueCount = 1 /\ issueTag = upstreamTag /\ (issueOpen => labeled) /\ (upstreamTag = 2 /\ issueOpen => emittedFinal))

====
