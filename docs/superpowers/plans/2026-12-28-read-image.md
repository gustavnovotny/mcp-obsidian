# read-image Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agent přes MCP zobrazí obrázek uložený ve vaultu.

**Architecture:** Nový modul `src/images.js` najde soubor, zkontroluje ho a případně zmenší. `server.js` výsledek vrátí jako MCP obsah typu `image`.

**Tech Stack:** Node (ESM), `@modelcontextprotocol/sdk`, `glob` 10, `sharp` ^0.34, vitest.

**Spec:** `docs/superpowers/specs/2026-12-28-read-image-design.md`

## Global Constraints

- Formáty: PNG, JPEG, GIF, WebP. Jiné se odmítnou.
- Vstupní soubor nejvýše `config.limits.maxFileSize` (10 MB).
- Delší strana výstupu nejvýše 1568 px, menší obrázky se nezvětšují.
- Výstup větší než 3,75 MB se překóduje do JPEG (kvalita 85). Tohle doplňuje spec.
- Jen čtení, jen uvnitř vaultu, i po `realpath`.
- Beze změn Docker Compose. CI běží na Node 18 a 20.
- **Vyvíjet ve worktree** (superpowers:using-git-worktrees). Hlavní složka je připojená do běžících kontejnerů jako `/app` a `npm ci` v ní by jim smazal `node_modules`.

## Review Focus

- Odkaz zkopírovaný z poznámky i se syntaxí: `![[obr.png|300]]` nebo `obr.png|300` → obrázek se najde.
- Markdown odkaz s `%20`: `Pasted%20image.png` → najde se `Pasted image.png`.
- Relativní odkaz `../assets/obr.png` z poznámky `note` → najde se, pokud zůstává ve vaultu.
- Velká přípona a znaky `()[]` v názvu: `Graf (1) [v2].PNG` → najde se.
- Poškozený nebo prázdný soubor → srozumitelná chyba, server běží dál.

---

### Task 1: Nalezení obrázku

**Files:**
- Create: `src/images.js`
- Test: `tests/images.test.js`

**Interfaces:**
- Consumes: `validatePathWithinBase` (`src/validation.js`), `Errors` (`src/errors.js`).
- Produces: `resolveImagePath(vaultPath: string, imagePath: string, notePath?: string): Promise<string>`, vrací absolutní `realpath`.

- [ ] **Step 0: Příprava.** V `main` commitnout `docs/` (spec a plán), vytvořit worktree, v něm `npm ci` a `npm test`. Zapsat výchozí stav testů. Pokud něco padá už teď, ohlásit to před pokračováním.
- [ ] **Step 1: Testy** nad dočasným vaultem (`mkdtemp`):
  - `finds exact vault path`: `media/a.png` → ten soubor.
  - `prefers note folder`: existuje `P/img/a.png` i `Q/a.png`; `('a.png','P/n.md')` → `P/img/a.png`.
  - `finds unique basename anywhere`: `a.png` → `assets/a.png`.
  - `rejects ambiguous name`: bez `note` dvě shody → `rejects.toThrow(/Ambiguous/)`, hláška obsahuje obě cesty.
  - `strips wikilink syntax`: `![[a.png|300]]` i `a.png|300`.
  - `decodes %20`: `Pasted%20image.png`.
  - `resolves ../ relative to note`: `('../assets/a.png','P/n.md')`.
  - `handles uppercase and brackets`: `Graf (1) [v2].PNG`.
  - `rejects traversal`: `../../etc/x.png` → `toThrow`.
  - `rejects symlink leaving vault`: symlink ve vaultu na soubor mimo → `toThrow(/outside/i)`.
  - `rejects unsupported type`: `x.svg`, `x.md` → `toThrow(/Unsupported image type/)`.
  - `reports missing file`: `toThrow(/Resource not found/)`.
- [ ] **Step 2:** `npx vitest run tests/images.test.js` → FAIL.
- [ ] **Step 3: Implementace** `resolveImagePath`. Pořadí: přesná cesta od kořene vaultu; relativně ke složce poznámky; přípona cesty pod složkou poznámky (`**`); přípona cesty kdekoli. Pro `glob` použít `escape()`.
- [ ] **Step 4:** Stejný příkaz → PASS.
- [ ] **Step 5:** `git add src/images.js tests/images.test.js && git commit -m "feat(read-image): resolve image paths inside vault"`

### Task 2: Načtení a zmenšení

**Files:**
- Modify: `src/images.js`, `package.json`, `package-lock.json`
- Test: `tests/images.test.js`

**Interfaces:**
- Produces: `readImage(vaultPath, imagePath, notePath?): Promise<{ data: string /* base64 */, mimeType: string, path: string /* relativní */, width: number, height: number }>`

- [ ] **Step 1:** `npm install sharp@^0.34`
- [ ] **Step 2: Testy** (obrázky generovat přes `sharp({ create })`):
  - `returns small image unchanged`: 100×50 PNG → bajty shodné se souborem, `mimeType === 'image/png'`.
  - `downscales large image`: 4000×2000 → `width === 1568`, `height === 784`.
  - `applies EXIF rotation when resizing`: JPEG 3000×1000 s `orientation: 6` → výška 1568.
  - `recompresses oversized output`: šumové PNG 1500×1500 (> 3,75 MB) → `mimeType === 'image/jpeg'`.
  - `rejects file over limit`: > 10 MB → `toThrow`.
  - `reports corrupt and empty file`: `toThrow(/Cannot read image/)`.
  - `never modifies the original`: po zmenšení 4000×2000 PNG jsou bajty i `mtime` souboru stejné a ve složce nepřibyl žádný soubor.
- [ ] **Step 3:** `npx vitest run tests/images.test.js` → FAIL.
- [ ] **Step 4: Implementace** `readImage`. `mimeType` určit z obsahu (`sharp().metadata()`), ne z přípony.
- [ ] **Step 5:** Stejný příkaz → PASS.
- [ ] **Step 6:** `git add -A src tests package.json package-lock.json && git commit -m "feat(read-image): load and downscale images"`

### Task 3: Zpřístupnění nástroje

**Files:**
- Modify: `src/server.js`, `src/toolDefinitions.js`, `src/response-formatter.js`, `README.md`
- Test: `tests/read-image-server.test.js`

**Interfaces:**
- Consumes: `readImage` z Task 2.
- Produces: `imageResponse(image, metadata = null)` → `content: [{type:'image', data, mimeType}, {type:'text', text: '<path> (<width>x<height>)'}]`; nástroj `read-image` s `path` (povinný) a `note` (volitelný), `additionalProperties: false`.

- [ ] **Step 1: Testy** přes `Client` a `InMemoryTransport` ze SDK:
  - `lists read-image in read-only mode`: `MCP_READONLY=1` → nástroj je v `listTools`.
  - `returns image content`: `content[0].type === 'image'`.
  - `returns error for corrupt file and keeps serving`: `isError === true`, další volání projde.
- [ ] **Step 2:** `npx vitest run tests/read-image-server.test.js` → FAIL.
- [ ] **Step 3: Implementace.** Přidat `case 'read-image'`, definici nástroje a `imageResponse`. K popisu `read-note` doplnit: `Embedded images (![[...]] or ![](...)) can be viewed with read-image; pass this note's path as "note".` Do README přidat sekci `read-image`.
- [ ] **Step 4:** `npm test` → vše PASS (vůči výchozímu stavu z Task 1).
- [ ] **Step 5:** `git add src tests README.md && git commit -m "feat(read-image): expose read-image tool"`

### Task 4: Nasazení a ověření (v hlavní složce)

Před tímto krokem si vyžádat souhlas: oba servery budou krátce nedostupné.

- [ ] **Step 1:** Sloučit větev do `main`.
- [ ] **Step 2:** `docker exec -w /app vault-mcp npm ci --omit=dev --no-audit --no-fund` → skončí bez chyby.
- [ ] **Step 3:** `docker restart vault-mcp vault-mcp-public`, potom `docker ps` → oba `Up`, v `docker logs` žádná chyba.
- [ ] **Step 4:** V obou kontejnerech zavolat `readImage('/vault', <skutečný screenshot z 30_Knowledge>)` přes `node -e` → vypíše `mimeType` a rozměry.
- [ ] **Step 5:** Uživatel v Claude znovu připojí konektor a nechá si screenshot popsat.
- [ ] **Step 6:** Push na GitHub jen po souhlasu uživatele.
