# 08 — The Guide in the citizen web app and the directory (work package 8a, P10-D6)

| | |
|---|---|
| Written | 30 December 2026 |
| Status | Built and tested on synthetic data and the 26 drafts (dev and test only, P10-DEC2). **Not acceptance**: Phase 10 is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | P10-D6: "In the public directory site and the citizen web app; the mobile app where it embeds web views. Arabic (right to left), French and English, checked with axe (ADR-014)" ([00](00-phase-10-start-and-specification-audit.md) §2) |
| Not here | The admin console (P10-D7) is work package 8b, a pull request of its own (§8) |

## 1. What was built

- **A Guide page in the citizen web app**, `/<lang>/guide`, in Arabic (right to left), French and English. It is shown
  only when the app runs as the citizen app (`APP_MODE=citizen`) and `GUIDE_URL` is set; otherwise the page is not
  found and the navigation has no link.
- **The web app's server calls guide-ai**; the browser never does (§3). The page works without scripts: the form posts
  and the answer comes back in the page (§5).
- **A link to the Guide in the public directory**, off by default and turned on with `--guide` (§6).
- **A browser test** in Chromium with axe-core, in the three languages, with and without scripts, and a CI job for it
  (§7).
- **One field added to guide-ai's answer**: each official source of the procedure card now carries the language of its
  own text (`ar`, `fr` or `null`). The catalogue already had it; the retriever dropped it. The page uses it to mark each
  title with its language, so a screen reader reads an Arabic title in Arabic on the French page.

## 2. What a person sees

- Before any question: what the Guide does, the disclaimer (the same text as guide-ai's, checked by a test), and a
  privacy note under the question box: do not write a name or an identity number; what the Guide recognises is
  removed; questions and answers are kept 30 days without those details (P10-PV3).
- After a question, for each exchange:
  - the question as typed, and the notices in the page's language (the draft label; "the information exists in Arabic
    and French, this answer quotes the French text" for an English question; "personal details were removed");
  - the answer, marked with the language it is written in (`lang` and `dir`), with each `[pN]` marker turned into a
    link to its passage below. A marker that names no passage stays as text;
  - for a refusal, the reason in the Guide's words and a link to the directory's offices page;
  - the procedure card: title, institution, its official sources, the online service, the directory page when the
    procedure is published, and a "draft, not reviewed" badge when it is not;
  - suggestions (other procedures) and the steps (a walkthrough, folded);
  - "where this comes from": each passage with its section, its official sources by title, and, for a generated
    answer, the passage's own text quoted;
  - the disclaimer again, and a feedback form (useful or not, with an optional reason) that goes to the review queue.
- The page keeps the last five exchanges in the browser only; reloading the page shows none. "Start a new
  conversation" forgets the conversation (§4).

The page's wording is PROPOSED (P10-PV12) and has not been read by native speakers (Q10-3); the disclaimer and the
Guide's own texts stay PROPOSED under P10-PV4 (Q10-5).

## 3. The web app's server in front of guide-ai

guide-ai has no edge route (Q10-4) and stays reachable only inside the cell. The web app's server (a Next.js server
action) is the only caller:

1. It starts a conversation (`POST /v1/guide/conversations`) the first time a person asks, and keeps the conversation's
   id, its token and its end in a cookie (§4).
2. It sends each question (`POST /v1/guide/conversations/{id}/messages`, the token as `Bearer`). If guide-ai no longer
   knows the conversation (404 or 401: ended, expired, or guide-ai's store was emptied), it starts a new one and asks
   once more.
3. It reads guide-ai's answer strictly: unknown sections, outcomes and refusals are refused; citations, cards and links
   that do not match are dropped; only `http` and `https` links are kept. What the page shows comes from that reading,
   never from guide-ai's text as HTML.
4. 429 becomes "the Guide is busy", 400 "the question cannot be read", anything else "the Guide cannot answer now";
   the question stays in the box.

**guide-ai's limits per person.** guide-ai counts its limits per client (P10-PV10). Behind the web app every call would
come from one address, so the web app's server names the person's address in `X-Forwarded-For` (the last address the
edge gateway added to its own request), and guide-ai runs with `GUIDE_TRUST_PROXY=true`, which takes the last entry. This
is safe only because guide-ai is reachable from the web app alone; if guide-ai is ever opened at the edge (Q10-4), the
gateway, not the person, must write that header. The README says so.

**Timeouts and redirects.** A call waits at most 90 s (a CPU model answer can take tens of seconds) and follows no
redirect. A request id (`X-Request-Id`) is passed so a call can be followed in both logs.

## 4. The conversation's token

- A cookie `__Host-civora_guide` when the app is served over https (`civora_guide` over http, which only dev and test
  allow), `HttpOnly`, `Secure` (over https, and on localhost), `SameSite=Strict`, path `/`, living until the conversation ends (guide-ai's `expires_at`); a conversation that
  ends in less than 30 s is not used.
- Its value is `<id>.<token>.<end>`. The token never reaches the page's HTML or a script (the browser test checks the
  HTML and `document.cookie`).
- "Start a new conversation" removes the cookie. guide-ai's conversation is not deleted: it ends on its own and its
  messages are removed after 30 days, like every other (P10-PV3).
- The Guide needs no sign-in. A signed-in person's session is not sent to guide-ai, and guide-ai's conversation is not
  linked to the person.

## 5. Accessibility, languages and pages without scripts

- The page's `lang` and `dir` follow the address (`ar` is right to left); the answer carries the language of its text,
  which can differ (an English question is answered from the French text); each official source title carries its own
  language when the catalogue gives it, else `dir="auto"`.
- The conversation is a `role="log"` region; the question box is described by its hint and the privacy note; errors are
  `role="alert"`; headings go h1 (page), h2 (conversation), h3 (each question), h4 (the answer), h5 (card, sources).
- The styles use logical properties only (`margin-inline-start`, `padding-inline`), so the right-to-left page mirrors.
- Without scripts the form posts to the same page and the server renders the answer; feedback works the same way.

## 6. The directory

The public directory (apps/directory) is static HTML on the same origin as the web app. Its pages get a "Ask the Guide"
link in the main navigation only when built or served with `--guide`; the default build is unchanged (a test checks
both, and that the sitemap does not change). It stays off until the Guide is open to the public (Q10-4): a link to a
page that is not served would be a dead end.

**The mobile app.** apps/mobile is an empty placeholder: there is no app and no web view to put the Guide in. P10-D6's
"the mobile app where it embeds web views" has nothing to apply to yet.

## 7. Tests

| Test | What it shows |
|---|---|
| Web unit tests (`apps/web/lib/guide.test.ts`, 16) | The configuration (an origin; https outside dev and test; refused in the clinic app), the catalogue keys in three languages, the disclaimer equal to guide-ai's, the question's bounds, the cookie's round trip, end and attributes, the forwarded address, the headers sent, the strict reading of answers and refusals, unsafe links dropped, markers turned into links |
| Directory test | No Guide link by default; with `--guide`, every page links `/<lang>/guide`; the sitemap unchanged |
| guide-ai API test | Each official source of the card carries `ar`, `fr` or `null` |
| Browser test (`infra/tests/guide-web/guide-web.cjs`, 51 checks; CI job `guide-web`) | guide-ai on PostgreSQL with pgvector and the 26 drafts, no model (every answer quoted, so the same every run), the web app's production build. In ar, fr and en: language and direction; the disclaimer; the navigation; a question about documents answered, its language marked, every citation reaching its passage, official sources named; the draft label; feedback reaching guide-ai's store; an eligibility question refused with the way to the institution; the cookie `HttpOnly` and `SameSite=Strict`, the token out of the HTML and of scripts; a new conversation. A Tunisian Arabic question answered from the Arabic text. A synthetic identity number removed before it is stored, and the page saying so. Without scripts: an answer on the page that comes back. The browser never calling guide-ai. guide-ai down: the page says so and keeps the question. axe-core (WCAG 2.2 A and AA) on 11 states: no violation |

The page without scripts is audited by serving its HTML again, with its styles and without its scripts, to a page that
has axe (axe needs scripts to run).

## 8. Left for later

- **Work package 8b: the admin console** (P10-D7) in the Workspace: the corpus, the review queue (feedback), the
  evaluation runs, the gateway's usage. guide-ai's admin routes take staff tokens for the audience `civora-guide`; the
  Workspace's tokens are DPoP-bound, which guide-ai does not check today, so 8b adds DPoP verification to guide-ai (as in
  the health bridge) and the Workspace's token for that audience.
- **Public exposure** (Q10-4): an edge route for `/<lang>/guide` and the directory's link. Not opened without the
  founder's approval.
- **Native speakers** read the page's wording (Q10-3); counsel the disclaimer (Q10-5).
- **A screen reader pass** by a person (NVDA or VoiceOver) in Arabic and French: axe checks rules, not use.
