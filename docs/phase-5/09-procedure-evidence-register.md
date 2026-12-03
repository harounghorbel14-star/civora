# 09 — Procedure evidence register: the 60 procedures (P5-D5, P5-AC1)

| | |
|---|---|
| Purpose | The evidence for each of the 60 procedures the directory must carry (Phase 0 §19, P5-D5): its authoritative source, when the source was read, the evidence status, and what is missing |
| Opened | 3 Dec 2026 |
| Rules | **A procedure is drafted only from an official source that was actually read.** Every step, document, condition and fee cites the source it comes from. When a source states no fee, the draft states none. A fact found on only one language version cites that version. When the versions disagree, the fact is blocked. **A procedure without adequate evidence stays a draft, or is blocked.** Nothing here is approved or published: that is the content team's four-eyes decision (B-03). The Dalil content is not bulk-copied (X-04) |
| Data | `content/tn/curation/*.json`: sources, drafts, blocked items, offices |
| Checks | `services/core/src/modules/catalogue/curation.test.ts` runs on every change: content QA (P5-T1), citation coverage, both languages, the dated-source rule. `catalogue.e2e.test.ts` loads every draft through the editors' API and checks the server's QA |
| Related | the documentation acquisition register ([08](08-documentation-acquisition-register.md)); blockers and decisions ([10](10-phase-5-registers.md) §2) |

## 1. Where things stand

| Status | Count | Meaning |
|---|---|---|
| **Drafted** | **26** | Cited draft, content QA clean (nothing blocking), loads through the API; not approved, not published |
| **Blocked** | **4** | The official source was read, but it contradicts itself or is out of date; nothing is drafted until it is resolved |
| Source not reachable | 30 | From the build environment, the official host resets the connection or sends an incomplete certificate chain (B-02). Or the host holds no procedure text (the local-authorities portal; e-Bawaba behind a sign-in). Or the page is a script-only application. Each was tried on 3 Dec 2026, the network hosts three times |
| **Total** | **60** | The target list (§3), a working selection by the build team: frequent citizen and business procedures across the main institutions. The founder or the content team can change it |

**Citation coverage of the 26 drafts:** 100 %. Every step, document, condition and fee cites a source read on 3 Dec 2026.

**AC1 (60 published, 100 % cited): not met.** 26 drafted, 0 published.

## 2. Sources read (all on 3 Dec 2026)

| Key | Institution | Document | Address | Language | Document date |
|---|---|---|---|---|---|
| fin-idf-fr / -ar | Ministry of Finance | Tax identifier | finances.gov.tn `/fr/octroi-dun-identifiant-fiscal`, `/ar/alhswl-ly-mrf-jbayy` | fr, ar | current site |
| fin-cert1-fr / -ar | Ministry of Finance | Certificates and attestations (1) | `/fr/certificats-attestations`, `/ar/asnad-alshhadat` | fr, ar | current site |
| fin-cert2-fr / -ar | Ministry of Finance | Certificates and attestations (2) | `/fr/certificats-et-attestations`, `/ar/alkhdmat-almqdwmt` | fr, ar | current site |
| fin-fu-fr / -ar | Ministry of Finance | Single formality for individual projects | `/fr/formalite-unique-pour-la-creation-des-projets-individuels`, `/ar/alajra-almwhd-lbth-almshary-alfrdyt` | fr, ar | current site |
| fin-autres-fr / -ar | Ministry of Finance | Other services | `/fr/autres-services`, `/ar/khdmat-mtfrwqt` | fr, ar | current site |
| fin-tele-fr | Ministry of Finance | Online tax settlement | `/fr/teleliquidation-des-impots` | fr | current site |
| fin-addr-fr / -ar | Ministry of Finance | Useful addresses (offices) | `/fr/adresses-utiles`, `/ar/adresses-utiles` | fr, ar | current site |
| jus-322 | Ministry of Justice | Non-bankruptcy; commercial books; business pledges | justice.gov.tn `index.php?id=322` (PDF) | ar | 2008-03-10 |
| jus-323 | Ministry of Justice | Proof of death and heirs | `index.php?id=323` (PDF) | ar | 2008-03-10 |
| jus-311 | Ministry of Justice | Legal aid | `index.php?id=311` (PDF) | ar | 2008-03-10 |
| jus-312 | Ministry of Justice | Maintenance | `index.php?id=312` (PDF) | ar | 2008-03-10 |
| jus-319 | Ministry of Justice | Nationality | `index.php?id=319` (PDF) | ar | 2008-03-10 |
| jus-321 | Ministry of Justice | Commercial register | `index.php?id=321` (PDF) | ar | 2012-04-16 |
| jus-318 | Ministry of Justice | Land registration | `index.php?id=318` (PDF) | ar | 2009-10-21 |
| dou-devises-fr / -ar | Customs | Currency and exchange | douane.gov.tn `/devises-et-change/`, `/ar/devises-et-change_ar/` | fr, ar | current site |
| dou-form | Customs | Online currency declaration | douane.gov.tn `/declaration-devise/` | fr | current site |
| son-faq-fr / -ar | SONEDE | Customer FAQ (subscriptions) | sonede.com.tn `/espace-client/faq/` and its Arabic version | fr, ar | current site |
| inai-loi-2016-22 | INAI (JORT extract) | Organic Law 2016-22 on access to information, JORT n° 26 of 29 March 2016, p. 1029 | inai.tn `/wp-content/uploads/2016/03/loi-22-inai.pdf` | ar | 2016-03-29 |
| inai-espace-ar / -fr | INAI | Access-to-information page, with the request and appeal forms | inai.tn `/espace-acces-information/`, `/fr/espace-acces-information/` | ar, fr | current site |

The Justice guides are PDFs. Their text was extracted with `pdftotext`, then normalised (NFKC, Arabic presentation forms). Their date is the PDF's creation date, because the guides carry none of their own.

## 3. The 60 procedures

Columns:
- **Status:** D drafted · B blocked · I identified, not read · U not reachable.
- **Missing:** what the source does not state, or what must be confirmed before approval. It is shortened here; each draft lists it in full under `missing`.

### 3.1 Drafted (26)

Rows keep their number in the target list: rows 45, 54 and 60 were drafted after the first pass.

| # | Code | Procedure | Institution | Sources | Status | Missing (short) |
|---|---|---|---|---|---|---|
| 1 | TN-FIN-001 | Tax identifier | Finance | fin-idf-fr, -ar | D | offices (F2); processing time |
| 2 | TN-FIN-002 | Certified copies conform to originals | Finance | fin-cert1 | D | offices; time |
| 3 | TN-FIN-003 | Vehicle tax clearance | Finance | fin-cert1 | D | offices; time |
| 4 | TN-FIN-004 | Release of a tax mortgage | Finance | fin-cert1 | D | offices; time |
| 5 | TN-FIN-005 | Road-transport compensation tax clearance | Finance | fin-cert2 | D | offices; time; fee not stated |
| 6 | TN-FIN-006 | Non-opposition, public contracts (1 TND) | Finance | fin-cert2 | D | offices |
| 7 | TN-FIN-007 | Non-opposition (1 TND) | Finance | fin-cert2 | D | offices |
| 8 | TN-FIN-008 | Deposit of funds at the Treasury (1 TND) | Finance | fin-cert2 | D | offices |
| 9 | TN-FIN-009 | Release of an ex-Caisse foncière mortgage | Finance | fin-cert2 | D | offices; time |
| 10 | TN-FIN-010 | Copy or extract of a registered deed (15 TND per page) | Finance | fin-cert2 | D | offices |
| 11 | TN-FIN-011 | Clearance of local-authority taxes | Finance | fin-cert2 | D | offices; time; fee not stated |
| 12 | TN-FIN-012 | Single formality, individual project | Finance | fin-fu | D | offices; time |
| 13 | TN-FIN-013 | Online tax settlement membership | Finance | fin-tele-fr | D | **French source only; the Arabic is a translation (T4)**; fee; time |
| 14 | TN-FIN-014 | Loan on gold pledge | Finance | fin-autres | D | offices; time |
| 15 | TN-FIN-015 | Purchase of monopoly goods by tobacconists | Finance | fin-autres | D | offices |
| 16 | TN-JUS-001 | Certificate of non-bankruptcy | Justice | jus-322 | D | **guide dated 2008 (B-09)**; the 2008 5-TND duty is not repeated; RNE naming; decree not read in the JORT; French translated |
| 17 | TN-JUS-002 | Numbering of commercial books (free) | Justice | jus-322 | D | 2008 guide; RNE naming; French translated |
| 18 | TN-JUS-003 | Registration of a business pledge (free) | Justice | jus-322 | D | 2008 guide; registration duties on the loan not stated |
| 19 | TN-JUS-004 | Certificate of a business pledge, or of none | Justice | jus-322 | D | 2008 guide; 5-TND duty not repeated; which court is not stated |
| 20 | TN-JUS-005 | Proof of death and heirs (hujjat al-wafat) | Justice | jus-323 | D | 2008 guide; fee not stated (art. 78 cited); time; texts not read in the JORT |
| 21 | TN-JUS-006 | Legal aid | Justice | jus-311 | D | 2008 guide; the law may have changed since 2007 |
| 22 | TN-JUS-007 | Maintenance claim | Justice | jus-312 | D | 2008 guide; bailiff costs; who is entitled, to be written from the code in force |
| 23 | TN-JUS-008 | Voluntary land registration | Justice (Land Court) | jus-318 | D | **guide dated 2009 (B-09)**; the amounts of the three payments; the list of court seats (2009) not repeated; time; French translated |
| 45 | TN-DOU-001 | Currency declaration at the border | Customs | dou-devises-fr, -ar; dou-form | D | **two French/Arabic disagreements left out (B-11):** the 10-dinar stamp, the 30,000-dinar re-export wording; the online form's status; the texts not read in the JORT; border posts (F2) |
| 54 | TN-SON-001 | Drinking-water subscription | SONEDE | son-faq-fr, -ar | D | **French/Arabic disagreement left out (B-12):** who may apply; the arrears condition (French only); no cost or time published; Decree 2017-157 not read in the JORT; districts (F2) |
| 60 | TN-AIN-001 | Request for access to information | Every public body (Organic Law 2016-22) | inai-loi-2016-22; inai-espace-ar, -fr | D | the French is a translation of the JORT's Arabic text (T4); later amendments not checked (B-02); exceptions (arts 24–28) to be summarised with a legal reviewer; officers (F2) |

For all 23: the content team's review, the four-eyes approval and the publication (B-03), and the translation review (T4, B-05).

### 3.2 Blocked (4)

| # | Code | Procedure | Institution | Source | Why blocked | To unblock |
|---|---|---|---|---|---|---|
| 24 | TN-FIN-B01 | Traffic fines | Finance | fin-autres-fr, -ar | The French and Arabic versions disagree on the amounts (21–60 vs 60 TND) and on doubling after 15 days | The ministry says which version is right (B-07) |
| 25 | TN-FIN-B02 | Vehicle sticker (circulation tax) | Finance | fin-autres-fr, -ar | The amounts table is headed 2010 | The finance law in force, read in the JORT (B-08) |
| 26 | TN-JUS-B01 | Nationality certificate and acquisition | Justice | jus-319 | The 2008 guide predates Law 2010-55, which replaced article 6 of the Nationality Code (secondary sources) | The code in force, read in the JORT (B-02) |
| 27 | TN-JUS-B02 | Commercial register | Justice | jus-321 | The 2012 guide predates Law 2018-52 (national business register) | The RNE's own pages (A-15) |

### 3.3 Not yet drafted (30)

Status:
- **U (reset):** the host resets the connection during the TLS handshake.
- **U (chain):** the host sends an incomplete certificate chain; verification is not bypassed.
- **U (no text):** the host answers but holds no procedure text, or holds it behind a citizen's sign-in.
- **U (script):** the page is a script-only application.

R-nn are the access-to-information requests of [11](11-access-to-information-requests.md).

| # | Procedure | Institution | Authoritative source | Status | Next step |
|---|---|---|---|---|---|
| 28 | Birth certificate extract | Municipalities; e-Bawaba online | collectiviteslocales.gov.tn; e-bawaba.tn | U (no text) | A municipality's own pages; R-06 (doc 11) |
| 29 | Death certificate extract | Municipalities | as above | U (no text) | As above |
| 30 | Marriage certificate extract | Municipalities | as above | U (no text) | As above |
| 31 | Certification of a signature | Municipalities | as above | U (no text) | As above |
| 32 | Certified copy | Municipalities | as above | U (no text) | As above |
| 33 | Residence certificate | Municipalities / Interior | as above; interieur.gov.tn | U (chain) | Read in a browser or from Tunisia; R-05 |
| 34 | Building permit | Municipalities | collectiviteslocales.gov.tn | U (no text) | A municipality's own pages; R-06 |
| 35 | National identity card | Interior | interieur.gov.tn | U (chain) | Read in a browser or from Tunisia; R-05 |
| 36 | Passport | Interior | interieur.gov.tn | U (chain) | As above |
| 37 | Criminal record extract (bulletin n° 3) | Interior | b3.interieur.gov.tn (linked from the national portal) | U (chain) | As above |
| 38 | Driving licence, first issue | ATTT | attt.com.tn | U (reset) | Read from Tunisia; R-07 |
| 39 | Registering for the driving test | ATTT | attt.com.tn `inscription.php` (portal link) | U (reset) | As above |
| 40 | Vehicle registration | ATTT | attt.com.tn | U (reset) | As above |
| 41 | Change of vehicle owner | ATTT | attt.com.tn | U (reset) | As above |
| 42 | Vehicle technical inspection | ATTT | attt.com.tn | U (reset) | As above |
| 43 | Registering a company | RNE | registre-entreprises.tn | U (script) | Read in a browser, or R-14 |
| 44 | Business register extract | RNE | registre-entreprises.tn | U (script) | As above |
| 46 | Employee affiliation | CNSS | cnss.tn | U (reset) | Read from Tunisia; R-08 |
| 47 | Self-employed affiliation | CNSS | cnss.tn | U (reset) | As above |
| 48 | Career statement | CNSS | cnss.tn (portal link) | U (reset) | As above |
| 49 | Retirement pension, private sector | CNSS | cnss.tn | U (reset) | As above |
| 50 | Health insurance card and choice of scheme | CNAM | cnam.nat.tn | U (reset) | Read from Tunisia; R-09 |
| 51 | Reimbursement of medical costs | CNAM | cnam.nat.tn | U (reset) | As above |
| 52 | Public-sector pension identifier | CNRPS | cnrps.nat.tn `/pratiques/mon-identifiant-cnrps` (portal link) | U (chain) | Read in a browser or from Tunisia; R-10 |
| 53 | Electricity connection | STEG | steg.com.tn | U (reset) | Read from Tunisia; R-11 |
| 55 | Land title information (titre foncier) | Land registry (CPF) | cpf.gov.tn (portal link) | U (chain) | Read in a browser or from Tunisia; R-12 |
| 56 | Release certificate, State property | Ministry of State Property | servicenligne.domainetat.tn (portal link) | U (reset) | Read from Tunisia; R-13 |
| 57 | Social services guide | Ministry of Social Affairs | social.tn (portal link) | U (reset) | Read from Tunisia; R-15 |
| 58 | Recognition of a foreign diploma | Ministry of Higher Education | mes.tn | U (chain) | Read in a browser or from Tunisia; R-16 |
| 59 | Registering as a job seeker | ANETI | emploi.nat.tn | U (reset) | Read from Tunisia; R-17 |

The national portal (tunisie.gov.tn) lists 560 online services by theme. Its pages for administrative services, transport, social affairs and justice were read (HTTP 200). They name services and link to each agency's site, but they hold no procedure text of their own. That is why they serve only to find sources (rows 37, 39, 45, 52, 55–57). After the hosts were allowed (3 Dec 2026), the customs pages were read (row 45). The other six agency hosts reset the connection or send an incomplete certificate chain.

## 4. What would move the count

1. **The network (B-02).** Of the 30 remaining targets:
   - 15 are on hosts that reset the connection;
   - 7 are on hosts that send an incomplete certificate chain;
   - 6 are municipal procedures the local-authorities portal does not carry;
   - 2 are on a script-only page.
   Reading the pages from Tunisia, or in a browser, would settle most of them. The access-to-information requests (doc 11, wave 2) ask for the internal texts behind them.
2. **Confirmations by the institutions (B-07, B-09, B-11, B-12; requests R-01 to R-04 of doc 11):** they would unblock TN-FIN-B01, let the content team approve the 8 Justice drafts, and restore the facts left out of the customs and SONEDE drafts.
3. **The content team (B-03):** nothing counts toward AC1 until it is approved and published.
