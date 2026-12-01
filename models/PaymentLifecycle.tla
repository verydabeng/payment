------------------------------ MODULE PaymentLifecycle ------------------------------
(***************************************************************************)
(* One payment, an orchestrator, and several providers, with an unreliable  *)
(* network: requests can time out before or after the provider processes  *)
(* them, timed-out requests can still arrive later ("ghosts"), and webhooks *)
(* are delivered in any order and duplicated.                               *)
(*                                                                          *)
(* We prove the orchestrator rules from docs/adr/0001:                      *)
(*   - fail over only when a call definitely did not execute               *)
(*   - an ambiguous call pins the payment and goes to reconciliation       *)
(*   - snapshots never move a payment backwards                             *)
(* FailoverOnAmbiguous = TRUE models the classic bug; TLC must find a       *)
(* double charge for it (see PaymentLifecycleBuggy.cfg).                    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Providers, MaxRetries, FailoverOnAmbiguous

None == "none"
Rank(s) == CASE s \in {"created", "unknown"} -> 0
             [] s = "authorized"              -> 2
             [] s \in {"captured", "declined", "failed"} -> 5
Terminal == {"captured", "declined", "failed"}

VARIABLES
  status,        \* our view of the payment
  pinned,        \* provider the payment is pinned to, or None
  charge,        \* provider-side truth: None | "authorized" | "captured" | "declined"
  reqTo,         \* provider of the in-flight request, or None
  reqProcessed,  \* has the provider processed the in-flight request?
  ghosts,        \* providers with a timed-out request that may still arrive
  webhooks,      \* delivered-in-any-order, possibly duplicated snapshots
  retries

vars == <<status, pinned, charge, reqTo, reqProcessed, ghosts, webhooks, retries>>

Charged(p) == charge[p] \in {"authorized", "captured"}

TypeOK ==
  /\ status \in {"created", "unknown", "authorized", "captured", "declined", "failed"}
  /\ pinned \in Providers \cup {None}
  /\ charge \in [Providers -> {None, "authorized", "captured", "declined"}]
  /\ reqTo \in Providers \cup {None}
  /\ ghosts \subseteq Providers

Init ==
  /\ status = "created" /\ pinned = None
  /\ charge = [p \in Providers |-> None]
  /\ reqTo = None /\ reqProcessed = FALSE
  /\ ghosts = {} /\ webhooks = {} /\ retries = 0

\* Provider processing is idempotent per payment (same idempotency key): a repeat changes nothing.
Process(p, result) ==
  /\ charge' = [charge EXCEPT ![p] = IF @ = None THEN result ELSE @]
  /\ webhooks' = webhooks \cup {[from |-> p, state |-> charge'[p]]}

SendAuth ==
  /\ status = "created" /\ reqTo = None
  /\ \E p \in Providers :
       /\ pinned \in {None, p}
       /\ pinned' = p /\ reqTo' = p /\ reqProcessed' = FALSE
  /\ UNCHANGED <<status, charge, ghosts, webhooks, retries>>

ProviderProcesses ==
  /\ reqTo # None /\ ~reqProcessed
  /\ \E r \in {"authorized", "declined"} : Process(reqTo, r)
  /\ reqProcessed' = TRUE
  /\ UNCHANGED <<status, pinned, reqTo, ghosts, retries>>

GhostArrives ==
  /\ \E g \in ghosts :
       /\ \E r \in {"authorized", "declined"} : Process(g, r)
       /\ ghosts' = ghosts \ {g}
  /\ UNCHANGED <<status, pinned, reqTo, reqProcessed, retries>>

RespondSuccess ==
  /\ reqTo # None /\ reqProcessed
  /\ status' = IF status \in {"created", "unknown"} THEN charge[reqTo] ELSE status
  /\ reqTo' = None
  /\ UNCHANGED <<pinned, charge, reqProcessed, ghosts, webhooks, retries>>

\* Connection refused / 429: provably not executed. Safe to unpin and fail over.
RespondRetryable ==
  /\ reqTo # None /\ ~reqProcessed /\ status = "created"
  /\ reqTo' = None /\ pinned' = None
  /\ UNCHANGED <<status, charge, reqProcessed, ghosts, webhooks, retries>>

\* Timeout / 5xx: may or may not have executed; an unprocessed request may still arrive later.
RespondAmbiguous ==
  /\ reqTo # None
  /\ ghosts' = IF reqProcessed THEN ghosts ELSE ghosts \cup {reqTo}
  /\ reqTo' = None
  /\ IF FailoverOnAmbiguous
       THEN status' = "created" /\ pinned' = None        \* BUG: treat as "try elsewhere"
       ELSE /\ status' = IF status = "created" THEN "unknown" ELSE status
            /\ pinned' = pinned
  /\ UNCHANGED <<charge, reqProcessed, webhooks, retries>>

\* Retry the same attempt (same idempotency key) against the pinned provider.
RetrySame ==
  /\ status = "unknown" /\ reqTo = None /\ retries < MaxRetries
  /\ reqTo' = pinned /\ reqProcessed' = FALSE /\ retries' = retries + 1
  /\ UNCHANGED <<status, pinned, charge, ghosts, webhooks>>

AcceptsSnapshot(from, to) ==
  /\ from \notin Terminal
  /\ Rank(to) >= Rank(from) /\ to # from
  /\ ~(from = "authorized" /\ to = "declined")

DeliverWebhook ==
  /\ \E w \in webhooks :
       status' = IF w.from = pinned /\ AcceptsSnapshot(status, w.state) THEN w.state ELSE status
  /\ UNCHANGED <<pinned, charge, reqTo, reqProcessed, ghosts, webhooks, retries>>

\* Poll the pinned provider. "Not found" is final only once no request can still arrive:
\* in practice, after the idempotency window or a void-by-key (Square). Modelled as pinned \notin ghosts.
Reconcile ==
  /\ status = "unknown" /\ reqTo = None /\ pinned # None
  /\ IF charge[pinned] # None
       THEN status' = charge[pinned]
       ELSE /\ pinned \notin ghosts
            /\ status' = "failed"
  /\ UNCHANGED <<pinned, charge, reqTo, reqProcessed, ghosts, webhooks, retries>>

Capture ==
  /\ status = "authorized" /\ pinned # None /\ charge[pinned] = "authorized" /\ reqTo = None
  /\ charge' = [charge EXCEPT ![pinned] = "captured"]
  /\ webhooks' = webhooks \cup {[from |-> pinned, state |-> "captured"]}
  /\ status' = "captured"
  /\ UNCHANGED <<pinned, reqTo, reqProcessed, ghosts, retries>>

Done == status \in Terminal /\ reqTo = None /\ ghosts = {} /\ UNCHANGED vars

Next ==
  \/ SendAuth \/ ProviderProcesses \/ GhostArrives
  \/ RespondSuccess \/ RespondRetryable \/ RespondAmbiguous
  \/ RetrySame \/ DeliverWebhook \/ Reconcile \/ Capture \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Safety properties

\* The headline: the customer is never charged by two providers.
NoDoubleCharge == Cardinality({p \in Providers : Charged(p)}) <= 1

\* Any charge belongs to the provider we're pinned to, so reconciliation can find it.
ChargeOnlyOnPinned == \A p \in Providers : Charged(p) => p = pinned

\* We never report captured without the provider having captured.
CapturedIsReal == status = "captured" => charge[pinned] = "captured"

\* "Failed" is only reported when nothing was charged anywhere.
FailedMeansNotCharged == status = "failed" => \A p \in Providers : ~Charged(p)

\* Status never moves backwards (correct configuration only).
Monotonic == [][Rank(status') >= Rank(status)]_status
=============================================================================
