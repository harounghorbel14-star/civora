# 08 — Official documentation acquisition register (P5-D5, X-04, X-06)

| | |
|---|---|
| Purpose | Where each official document the directory needs comes from, by what lawful channel, and whether it has actually been obtained |
| Opened | 3 Dec 2026 |
| Rule | A document is **acquired** only when its contents were read and verified, with the address and the date. A search-engine snippet, a press article or a private aggregator is not acquisition. Nothing is obtained by getting around a login, a paywall, a permission or a confidentiality restriction; no one is impersonated; nothing is invented |
| Related | the procedure evidence register ([09](09-procedure-evidence-register.md)); the blocker and decision register ([10](10-phase-5-registers.md) §2) |

## 1. Classes

| Class | Meaning |
|---|---|
| **Public** | Published by the institution for anyone (a public page, a JORT text, a downloadable form) |
| **Non-public, lawfully obtainable** | Not published, but a citizen or company can ask for it: by a request under Organic Law 2016-22 on access to information, or with a licence or agreement |
| **Restricted** | Internal or confidential: not obtainable without an explicit legal authorisation, which CIVORA does not seek for the directory |
| **Unavailable** | Does not exist, or not found |

**The lawful channel for non-public documents: Organic Law n° 2016-22 of 24 March 2016 on the right of access to information.**
- The request is written and goes to the institution's access-to-information officer (*chargé de l'accès à l'information*).
- The institution answers within **20 days** of receiving the request, or 10 days for consultation on the spot.
- If the request is incomplete, the officer has 15 days to say so.
- An appeal to the head of the institution can be made within 20 days.

These figures were **checked against the JORT text** of the law (n° 26 of 29 March 2016, pp. 1029–1032), read on 3 Dec 2026 from the copy published by the access-to-information authority (A-17). The full procedure, the request pack and the register of requests are in [11](11-access-to-information-requests.md).

**Who files the requests:** only the founder or the content team can, in their own name. CIVORA never sends one on an institution's behalf or under another identity.

## 2. Register

Status values:
- **acquired** (contents read and verified);
- **identified** (exists, address known, not read);
- **not reachable from the build environment** (the cause is given);
- **to request** (lawful request to file);
- **not started**.

Verification is the date and the evidence of the read: HTTP status, and the page's own title.

| ID | Institution and department | Document and purpose | Class | Official source or contact channel | Acquisition method | Authorisation needed | Status | Evidence, verification date |
|---|---|---|---|---|---|---|---|---|
| A-01 | Ministry of Finance | Procedure pages in French: tax identifier; certificates and attestations (2 pages, 10 procedures); single formality for individual projects; other services; online tax settlement. **Purpose:** 15 procedures curated | Public | finances.gov.tn (`/fr/octroi-dun-identifiant-fiscal`, `/fr/certificats-attestations`, `/fr/certificats-et-attestations`, `/fr/formalite-unique-pour-la-creation-des-projets-individuels`, `/fr/autres-services`, `/fr/teleliquidation-des-impots`) | Read on the public site | None | **acquired** | HTTP 200 for each, titles recorded in `content/tn/curation/finance.json`; 3 Dec 2026 |
| A-02 | Ministry of Finance | The same procedures, Arabic version | Public | finances.gov.tn (`/ar/alhswl-ly-mrf-jbayy`, `/ar/alkhdmat-almqdwmt`, `/ar/asnad-alshhadat`, `/ar/alajra-almwhd-lbth-almshary-alfrdyt`, `/ar/khdmat-mtfrwqt`) | Read on the public site | None | **acquired** (5 of 6; no Arabic page read for online tax settlement) | HTTP 200; 3 Dec 2026. **Two disagreements with the French found:** traffic-fine amounts and doubling; the decree/order naming of the 2008 text (terminology only) |
| A-03 | Ministry of Finance | Directory of offices: recettes des finances, tax offices. **Purpose:** the office locator (F2) | Public | finances.gov.tn `/fr/adresses-utiles` | Read on the public site | None | **acquired** for Tunis: the 19 offices whose French and Arabic entries agree are registered; 6 held back for discrepancies; offices of other governorates not read | HTTP 200 for both versions; 3 Dec 2026. `content/tn/curation/finance.json` (`offices`, `offices_not_registered`) |
| A-04 | Ministry of Finance | Forms: single-formality declaration (`imprime_IU.pdf`), pledge-loan request (`imprime_PSG.pdf`), membership form for online tax settlement | Public | finances.gov.tn `/sites/default/files/...` | Download | None | **identified**, not downloaded | Links read on the procedure pages; 3 Dec 2026 |
| A-05 | Imprimerie officielle (IORT) | The JORT: the legal texts each procedure cites (decrees, laws, finance laws) | Public | iort.gov.tn | Read on the public site | None | **not reachable from the build environment**: 503 at first; after the host was allowed, the connection is reset during the TLS handshake | 3 Dec 2026 (tried three times) |
| A-06 | Presidency of Government | legislation.tn: national legal portal (laws, decrees, circulars of the head of government) | Public | legislation.tn | Read on the public site | None | **not reachable**: the host did not resolve at first; it now answers HTTP 503 | 3 Dec 2026 |
| A-07 | Presidency of Government, Direction générale des réformes et prospective administratives | The national administrative-procedures platform and the simplification programme (about 2,250 procedures, 2025–2027) | Non-public until launched | pm.gov.tn; the Directorate | Follow the launch; ask the Directorate for access as a partner | Agreement | **to request** (founder) | Press reports only (BusinessNews, Oct 2026), not the platform itself |
| A-08 | Presidency of Government | The Dalil procedure content: licence for reuse (X-04) | Non-public, lawfully obtainable (licence) | Presidency of Government | Licence request | Licence (decision Q5-2) | **not started** (founder) | Phase 0 integration register X-04 |
| A-09 | Ministry of Communication Technologies | e-Houwiya (Mobile ID) and e-Bawaba: descriptions of the online services (e.g. online birth extracts) | Public (descriptions); the services need an e-Houwiya account | e-bawaba.tn, mobile-id.tn | Read on the public site | None for the descriptions; using a service needs the citizen's own account | **no procedure text reachable**: e-bawaba.tn now answers, but redirects to its sign-in page (`/auth/login`). Nothing behind the sign-in is read: it needs a citizen's own account | 3 Dec 2026 |
| A-10 | Ministry of the Interior | Procedures: national ID card, passport, bulletin n° 3, residence | Public | interieur.gov.tn; portail.interieur.gov.tn | Read on the public site | None | **not reachable**: 503 at first; now the server sends an incomplete certificate chain, so TLS verification fails (verification is not bypassed) | 3 Dec 2026 |
| A-11 | Ministry of Justice | Procedure guides: certificate of non-bankruptcy, proof of death, nationality, legal aid, maintenance, commercial register, land registration; request forms; lists of courts and regional administrations | Public | justice.gov.tn (`index.php?id=322, 323, 319, 311, 312, 321, 318, 535, 201, 242`) | Read on the public site | None | **acquired**: 7 guides (PDF, Arabic, dated 2008–2012 by their creation date): ids 322, 323, 311, 312, 319, 321, 318. 8 procedures drafted, 2 guides blocked as out of date (doc 09) | HTTP 200, application/pdf for each; text extracted with pdftotext; 3 Dec 2026 |
| A-12 | Government of Tunisia (national portal) | The portal's service catalogue: 560 services by theme (administrative 93, transport 61, social affairs 33, employment 46, justice 2) | Public | tunisie.gov.tn | Read service by service; **no bulk copy** (X-04) | None | **acquired** as a finding aid: the service lists of four themes were read: administrative services (pages 1–5 of 9), transport (pages 1–5 of 7), social affairs (all 4 pages) and justice (1 page). They name services and link to the agencies' sites; they hold no procedure text | HTTP 200 for each page; 3 Dec 2026 |
| A-13 | CNSS | Affiliation, registration, pensions | Public | cnss.tn | Read on the public site | None | **not reachable**: 503 at first; now the connection is reset during the TLS handshake | 3 Dec 2026 |
| A-14 | CNAM | Social insurance card, choice of scheme, reimbursements | Public | cnam.nat.tn | Read on the public site | None | **not reachable**: 503 at first; now the connection is reset during the TLS handshake | 3 Dec 2026 |
| A-15 | Registre national des entreprises (RNE) | Registrations of individuals and companies; extracts | Public | registre-entreprises.tn | Read on the public site | None | **not readable**: the page is an application that loads its content by script (empty page body) | HTTP 200, empty body; 3 Dec 2026 |
| A-16 | ATTT, STEG, SONEDE, local authorities | Driving licence and registration; electricity and water subscriptions; municipal certificates | Public | attt.com.tn, steg.com.tn, sonede.com.tn, collectiviteslocales.gov.tn | Read on the public site | None | **SONEDE acquired**: the customer FAQ in French and Arabic (`/espace-client/faq/`), 1 procedure drafted (TN-SON-001), with a French/Arabic disagreement left out (doc 09). **ATTT, STEG:** the connection is reset during the TLS handshake. **Local authorities:** the portal answers (HTTP 200), but holds no procedure for citizens: its citizen space is empty ("opening soon"), and its guides are for municipal staff (budgets, performance evaluation) | SONEDE: HTTP 200 for both versions; collectiviteslocales.gov.tn: HTTP 200, pages `/فضاء-المواطن/` and `/guides-et-manuels/` read; 3 Dec 2026 |
| A-17 | Official journal (JORT), copy published by the INAI | Organic Law 2016-22 on access to information (JORT n° 26 of 29 March 2016, pp. 1029–1032), and the INAI's request and appeal forms: the channel for A-18 | Public | inai.tn `/wp-content/uploads/2016/03/loi-22-inai.pdf` (a JORT extract); the forms on the INAI's access-to-information page (`/espace-acces-information/`, `/fr/espace-acces-information/`) | Read | None | **acquired**: the Arabic text read in full (text extracted, normalised); the forms read (PDF rendered as images). 1 procedure drafted (TN-AIN-001). Later amendments not checked (A-05, A-06) | HTTP 200, application/pdf; 3 Dec 2026 |
| A-18 | Each ministry concerned | Internal procedure manuals, circulars and instructions that set the documents required | Non-public, lawfully obtainable (access-to-information request), unless classified | The access-to-information officer of each institution (art. 32 of the law) | A written request under Organic Law 2016-22, by the founder or the content team, in their own name | None beyond the request; refusals can be appealed | **to request** (founder): 17 requests drafted ([11](11-access-to-information-requests.md) §5): 4 to resolve blocked facts (customs, SONEDE, Finance, Justice), 13 for the internal texts behind the procedures not yet drafted. **None filed** | — |
| A-19 | Open data portal (X-06) | Datasets of administrative services or offices, if published | Public | data.gov.tn | Read and download | Licence of each dataset | **not reachable**: the host did not resolve at first; now the server sends an incomplete certificate chain, so TLS verification fails (verification is not bypassed) | 3 Dec 2026 |
| A-20 | Idaraty (private) | Aggregated procedure pages | Public, but **not an official source**: a private platform founded in 2020 | idaraty.tn | Used only to find where an official page is; **never cited** | — | **excluded as a source** | Search results (Managers, Kapitalis, WeAreTech), 3 Dec 2026 |
| A-21 | DCAF (Geneva Centre) | Collection of Tunisian security-sector legal texts | Public, **not the official publisher** | legislation-securite.tn | Read a text, then cite its JORT reference (the official source) | — | **reachable** (HTTP 200) | 3 Dec 2026 |
| A-22 | Interior, Customs, CNRPS, land registry (CPF), Ministry of State Property, ATTT, Ministry of Social Affairs | The procedure pages the national portal links to: bulletin n° 3, currency declaration, CNRPS identifier, land titles, State-property release, driving-test registration, social services guide | Public | b3.interieur.gov.tn, douane.gov.tn, cnrps.nat.tn, cpf.gov.tn, servicenligne.domainetat.tn, attt.com.tn, social.tn | Read on the public site | None | **Customs acquired**: the currency pages in French and Arabic and the online declaration form; 1 procedure drafted (TN-DOU-001), with two French/Arabic disagreements left out (doc 09). **b3.interieur.gov.tn, cnrps.nat.tn, cpf.gov.tn:** the server sends an incomplete certificate chain, so TLS verification fails (verification is not bypassed). **servicenligne.domainetat.tn, social.tn, attt.com.tn:** the connection is reset during the TLS handshake | Customs: HTTP 200 for `/devises-et-change/`, `/ar/devises-et-change_ar/`, `/declaration-devise/`; the others tried three times; 3 Dec 2026 |
| A-23 | Official journal (JORT) | Law n° 2010-55 of 1 Dec 2010 amending the Nationality Code; Law n° 2018-52 of 29 Oct 2018 on the national business register. **Purpose:** they show that two Justice guides are out of date | Public | JORT (A-05); copies on refworld.org and icnl.org | Read in the JORT | None | **identified** through secondary sources (search results); the texts themselves are not read. The guides they supersede are blocked, not drafted | 3 Dec 2026 |
| A-24 | Ministry of Higher Education; ANETI | Recognition of a foreign diploma; registering as a job seeker | Public | mes.tn; emploi.nat.tn | Read on the public site | None | **not reachable**: mes.tn: the server sends an incomplete certificate chain, so TLS verification fails (verification is not bypassed); emploi.nat.tn: the connection is reset during the TLS handshake | 3 Dec 2026 |

## 3. What would unblock the most

1. **Network.** The hosts were added to the environment's allowed list on 3 Dec 2026 (approved by the founder). Customs, SONEDE and the INAI could then be read. The others fail in one of two ways:
   - **They reset the connection** during the TLS handshake: IORT, CNSS, CNAM, ATTT, STEG, State property, social.tn, emploi.nat.tn, and finances.gov.tn on a later try. The sites may refuse traffic from abroad. Read them from Tunisia.
   - **They send an incomplete certificate chain:** interieur.gov.tn and its portal, b3, cnrps, cpf, mes.tn, data.gov.tn. A browser fills the gap; a strict client does not. Fetching the missing intermediate certificate from the certificate authority (crt.sectigo.com) was **refused by the session's permission check**. Verification is not bypassed. Read them in a browser, or from Tunisia.
2. **What the network will not solve:**
   - the municipal procedures: the local-authorities portal holds none;
   - e-Bawaba: behind a citizen's sign-in;
   - the RNE: a script-only page.
   For these, a municipality's own pages, or the requests of [11](11-access-to-information-requests.md).
3. **Founder:** a licence request for the Dalil (A-08), and the access-to-information requests drafted in [11](11-access-to-information-requests.md) (A-18), filed in their own name.
