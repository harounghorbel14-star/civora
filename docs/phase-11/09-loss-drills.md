# 09 — Losing the key service, the file storage and the Guide while people use them

| | |
|---|---|
| Date | 2 January 2027 |
| Work package | 7, second half (P11-T4) |
| Status | Run on synthetic data, in containers, with real browsers, every night. **Not run in a hosted cell, nor with people on call** |

## 1. What the drill does

Each loss happens in the middle of a journey that already ran every night, with people signed in and work half done. The service behind them is taken away, used, and brought back. CIVORA's own services are never restarted.

| What goes away | How | Journey |
|---|---|---|
| Health key service (OpenBao) | Hanging, then stopped | A patient's consent and a clinician's emergency access are open |
| File storage of the requests' documents | Stopped, then hanging (connected, never an answer) | A citizen uploads; an officer works on the same request |
| The Guide (`guide-ai`) | Killed, then hanging | A citizen asks, and opens the kept history |

A hang is tried separately because it is worse than a stop: nothing says that the service is gone, and only a time limit ends the wait.

## 2. What people see now

| | During the loss | After |
|---|---|---|
| Health | Nothing new can be signed: a new consent is refused, with nothing half made. An open emergency access shows "not available now" and stays open. A patient can still withdraw a consent, at once | The same emergency access reads again. The access log and its signatures verify |
| Documents | A new document is refused: not stored, try again later. A stored one answers "not available now". The rest of the request and the officer's queue work | Stored documents are whole; new ones are accepted |
| Guide | "The Guide cannot answer now", with the question kept. The person's requests open as before | The next question is answered. Nothing of the history is lost |

The limits checked: 10 seconds when the service is gone, 30 when it hangs; 10 in both cases for the key service.

## 3. What was found

The drill was first run on the code as it was. It failed for all three.

| # | Finding | Severity | Status |
|---|---|---|---|
| S11-19 | **Losing the key service ended a clinician's emergency access.** A minute after the loss, the health bridge took "I cannot check this access" for "this access is not valid". The clinic's page dropped it for good, in the middle of an emergency. And when the key service was slow to fail, each question put to it cost 5 seconds: 10 for a consent, and again on each page (seen in the first run in CI) | Medium | Closed, 2 January 2027 |
| S11-20 | **The supervising authority was told that the access log had been altered.** The page said so, and the alert for it calls people to handle a security incident and keep the database untouched. The log was intact: its signatures could not be checked | Medium | Closed, 2 January 2027 |
| S11-21 | **With the file storage away, a citizen's stored document answered "not found", as if it had been lost**, and the core logged an internal error. With the storage hanging, a citizen waited more than 30 seconds to learn that a new document was not stored | Low | Closed, 2 January 2027 |
| S11-22 | **When the Guide hung, a person waited 105 seconds to be told so**: 15 for a first attempt and 90 for a second | Low | Closed, 2 January 2027 |

Nothing is deployed and no real data was ever held, so nobody was affected. The severities are engineering's proposal.

## 4. What changed

- **S11-19 and S11-20.** A key service that does not answer is now an error of its own (503), never "not valid" or "altered". A signature that is really wrong is still refused, and a changed log is still reported; both have tests. After one slow failure the bridge does not ask again for 5 seconds and says "not available now" at once, so nobody waits for each question. While the key service is away, the check of the log counts as not done, and the alert `CivoraHealthKeyServiceDown` is raised after two minutes (nobody is on call yet).
- **S11-21.** The core gives the file storage 15 seconds to store, 10 to read and 5 to delete. A failure answers 503 and is counted, and the web app never turns a fault of ours into "not found". The alert `CivoraDocumentsFailing` is new.
- **S11-22.** Starting a conversation has 10 seconds, and a hang is not tried twice. Only an answer or an explanation may take up to 90 seconds, because the model can need 60.

A check of the Guide console failed now and then for a reason of its own, and is corrected: one random reference in forty was all digits, and the filter for phone numbers removed it.

## 5. When `CivoraDocumentsFailing` fires

1. The alert names what failed: `object-store` or `malware-scanner`. Nothing unscanned was stored, and nobody was told that a document was accepted when it was not.
2. For the object store, read the core's lines with the event `cases.document-store-failed`: whether it was storing or reading, and the error.
3. Bring the service back. The core needs no restart. People send the refused documents again themselves.
4. The alert ends by itself 30 minutes after the last failure.

## 6. Limits, and a question

- **A clinician cannot read during the loss, even with an emergency access already open.** The bridge refuses what it cannot verify. Accepting the last known public keys for a short time, such as 30 minutes, would let open accesses continue; the price is that a key withdrawn in that time would still be accepted. **This is a choice between safety of care and strictness, for the founder with a clinical adviser** (Q11-10).
- The supervising authority cannot read its list of emergency accesses during the loss: their justifications are encrypted with that service. The page says "not available now".
- A question asked in a conversation already open, to a Guide that hangs, can still wait 90 seconds.
- A download refused by the file storage shows the browser's own error page, not one of ours.
- An upload cut off while the storage hangs may leave a sealed file that no request lists. It cannot be read, and nothing removes it yet.
- No deployment file brings up the file storage or the scanner (S11-8): they were drilled as the tests start them.
- The databases, Valkey and the loss of a node or a site have their own nightly rehearsals. "Key service" here is the health one: the keys of digital documents are not in it, and their loss was not drilled.
