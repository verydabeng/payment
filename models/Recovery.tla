------------------------------ MODULE Recovery ------------------------------
(***************************************************************************)
(* Crash recovery for one payment's operations (authorise, capture, refund). *)
(* Durable: each operation's intent, the alarm, the review flag. Volatile:  *)
(* the request in progress and the call on the wire, lost on a crash.       *)
(* The network loses responses; a request lost before reaching the provider *)
(* may still arrive later (a ghost). The provider dedupes by idempotency    *)
(* key until its window passes.                                             *)
(*                                                                          *)
(* We prove (docs/adr/0006):                                                *)
(*   NoDoubleExecution  no operation is executed twice by the provider      *)
(*   DoneIsReal         we only record "done" for what really executed      *)
(*   Settles            every intent ends done, or flagged for review       *)
(* Two buggy configs must fail: WriteAheadAlarm = FALSE (the alarm set after *)
(* the call, as before ADR 0006) breaks Settles; ResendAfterWindow = TRUE    *)
(* breaks NoDoubleExecution.                                                *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxCrashes, MaxLosses, WriteAheadAlarm, ResendAfterWindow

Ops == {"auth", "capture", "refund"}
None == "none"

VARIABLES
  opState,    \* durable: "none" | "intent" | "done" per operation
  alarm,      \* durable: the payment's alarm is armed
  review,     \* durable: flagged for a person
  expired,    \* the provider has forgotten o's idempotency key
  execCount,  \* provider truth: times o was executed
  request,    \* volatile: operation the live request is working on
  inflight,   \* volatile: operation on the wire
  processed,  \* has the provider processed the request on the wire?
  ghosts,     \* lost requests that may still reach the provider
  alive, crashes, losses

vars == <<opState, alarm, review, expired, execCount, request, inflight, processed, ghosts,
          alive, crashes, losses>>

TypeOK ==
  /\ opState \in [Ops -> {"none", "intent", "done"}]
  /\ execCount \in [Ops -> 0..3]
  /\ request \in Ops \cup {None} /\ inflight \in Ops \cup {None}
  /\ ghosts \subseteq Ops

Init ==
  /\ opState = [o \in Ops |-> "none"] /\ alarm = FALSE /\ review = FALSE
  /\ expired = [o \in Ops |-> FALSE] /\ execCount = [o \in Ops |-> 0]
  /\ request = None /\ inflight = None /\ processed = FALSE /\ ghosts = {}
  /\ alive = TRUE /\ crashes = 0 /\ losses = 0

Prereq(o) == CASE o = "auth"    -> TRUE
               [] o = "capture" -> opState["auth"] = "done"
               [] o = "refund"  -> opState["capture"] = "done"

StillPending(o) == \E x \in Ops \ {o} : opState[x] = "intent"

\* The provider dedupes by key while it remembers it; after the window a resend executes again.
Execute(o) == execCount' = [execCount EXCEPT ![o] = IF @ > 0 /\ ~expired[o] THEN @ ELSE @ + 1]

\* A request records the intent (and, with write-ahead, arms the alarm in the same write).
Begin(o) ==
  /\ alive /\ request = None /\ inflight = None /\ opState[o] = "none" /\ Prereq(o)
  /\ opState' = [opState EXCEPT ![o] = "intent"]
  /\ alarm' = (alarm \/ WriteAheadAlarm)
  /\ request' = o
  /\ UNCHANGED <<review, expired, execCount, inflight, processed, ghosts, alive, crashes, losses>>

SendFromRequest ==
  /\ alive /\ request # None /\ inflight = None /\ opState[request] = "intent"
  /\ inflight' = request /\ processed' = FALSE
  /\ UNCHANGED <<opState, alarm, review, expired, execCount, request, ghosts, alive, crashes, losses>>

\* Recovery resends the SAME key, but only inside the provider's idempotency window.
AlarmSend(o) ==
  /\ alive /\ alarm /\ request = None /\ inflight = None /\ opState[o] = "intent"
  /\ ~expired[o] \/ ResendAfterWindow
  /\ inflight' = o /\ processed' = FALSE
  /\ UNCHANGED <<opState, alarm, review, expired, execCount, request, ghosts, alive, crashes, losses>>

\* Past the window, recovery flags the payment instead of resending.
AlarmReview(o) ==
  /\ alive /\ alarm /\ request = None /\ inflight = None /\ opState[o] = "intent"
  /\ expired[o] /\ ~ResendAfterWindow /\ ~review
  /\ review' = TRUE
  /\ UNCHANGED <<opState, alarm, expired, execCount, request, inflight, processed, ghosts, alive, crashes, losses>>

ProviderProcess ==
  /\ inflight # None /\ ~processed
  /\ Execute(inflight) /\ processed' = TRUE
  /\ UNCHANGED <<opState, alarm, review, expired, request, inflight, ghosts, alive, crashes, losses>>

GhostArrives ==
  /\ \E g \in ghosts : Execute(g) /\ ghosts' = ghosts \ {g}
  /\ UNCHANGED <<opState, alarm, review, expired, request, inflight, processed, alive, crashes, losses>>

\* The response arrives: done. The alarm stays armed while anything else is pending.
Respond ==
  /\ alive /\ inflight # None /\ processed
  /\ opState' = [opState EXCEPT ![inflight] = "done"]
  /\ alarm' = StillPending(inflight)
  /\ inflight' = None /\ request' = None
  /\ UNCHANGED <<review, expired, execCount, processed, ghosts, alive, crashes, losses>>

\* Timeout: the outcome is unknown; the request ends and arms the alarm (both designs did this).
LoseResponse ==
  /\ alive /\ inflight # None /\ losses < MaxLosses
  /\ ghosts' = IF processed THEN ghosts ELSE ghosts \cup {inflight}
  /\ inflight' = None /\ request' = None /\ alarm' = TRUE /\ losses' = losses + 1
  /\ UNCHANGED <<opState, review, expired, execCount, processed, alive, crashes>>

\* The process dies: everything volatile is gone, including "set the alarm after the call".
Crash ==
  /\ alive /\ crashes < MaxCrashes
  /\ ghosts' = IF inflight # None /\ ~processed THEN ghosts \cup {inflight} ELSE ghosts
  /\ alive' = FALSE /\ inflight' = None /\ request' = None /\ crashes' = crashes + 1
  /\ UNCHANGED <<opState, alarm, review, expired, execCount, processed, losses>>

Restart ==
  /\ ~alive /\ alive' = TRUE
  /\ UNCHANGED <<opState, alarm, review, expired, execCount, request, inflight, processed, ghosts, crashes, losses>>

\* The window is far longer than any network delay: it passes only when nothing is on the wire.
Expire(o) ==
  /\ opState[o] = "intent" /\ ~expired[o] /\ inflight # o /\ o \notin ghosts
  /\ expired' = [expired EXCEPT ![o] = TRUE]
  /\ UNCHANGED <<opState, alarm, review, execCount, request, inflight, processed, ghosts, alive, crashes, losses>>

Next ==
  \/ \E o \in Ops : Begin(o) \/ AlarmSend(o) \/ AlarmReview(o) \/ Expire(o)
  \/ SendFromRequest \/ ProviderProcess \/ GhostArrives \/ Respond \/ LoseResponse \/ Crash \/ Restart

Fairness ==
  /\ WF_vars(SendFromRequest) /\ WF_vars(ProviderProcess) /\ WF_vars(Respond) /\ WF_vars(Restart)
  /\ WF_vars(GhostArrives) /\ \A o \in Ops : WF_vars(AlarmSend(o)) /\ WF_vars(AlarmReview(o))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
NoDoubleExecution == \A o \in Ops : execCount[o] <= 1

DoneIsReal == \A o \in Ops : opState[o] = "done" => execCount[o] >= 1

\* Every intent is eventually done, or a person is asked to look.
Settles == \A o \in Ops : (opState[o] = "intent") ~> (opState[o] = "done" \/ review)
=============================================================================
