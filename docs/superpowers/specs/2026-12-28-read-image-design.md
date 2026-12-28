# Návrh: nástroj `read-image`

Datum: 2026-12-28. Velikost: malá změna.

## Proč
Velká část informací ve vaultu jsou screenshoty z webů, knih a prezentací. Agenti je teď nevidí.

## Cíl
Agent umí přes MCP zobrazit obrázek uložený ve vaultu.

Mimo rozsah: OCR a hledání v obrázcích, PDF a soubory prezentací, SVG, přesouvání starých příloh z `assets/`, změny připojených složek v Docker Compose.

## Zvažované přístupy
- **A. Nástroj `read-image`** (vybráno): malá změna, agent vidí celý obrázek. Hledání v textu screenshotů neřeší.
- **B. Přepis obrázků do `.md`**: obsah by šel hledat, ale je potřeba dávkové zpracování a průběžná údržba.
- **C. A a potom B**: B se doplní jen tehdy, když bude chybět.

## Řešení
- `read-image` s parametry `path` (povinný) a `note` (volitelný, cesta poznámky s odkazem). Vrací MCP obsah typu `image`.
- Formáty: PNG, JPEG, GIF, WebP.
- Hledání souboru: přesná cesta ve vaultu, potom složka poznámky `note` včetně podsložek, potom jedinečný název kdekoli ve vaultu. Při více shodách chyba se seznamem cest.
- Zabezpečení: jen čtení, pouze uvnitř vaultu, a to i po vyhodnocení symbolických odkazů.
- Popis `read-note` doplnit o zmínku, že vložené obrázky lze otevřít přes `read-image`.

## Rozhodnutí navíc (k posouzení)
- Obrázky s delší stranou nad 1568 px server zmenší, aby odpověď nebyla zbytečně velká. Drobný text na velmi velkých screenshotech tím může být hůře čitelný.
- Zmenšování zajistí nová závislost `sharp`.
- Limit vstupního souboru zůstává 10 MB.

## Nasazení
- Kontejnery spouštějí `npm ci` jen když chybí `node_modules`. Po přidání závislosti je proto nutné spustit `npm ci --omit=dev` ručně a restartovat `vault-mcp` i `vault-mcp-public`.
- Veřejný server uvidí obrázky jen ve složkách, které už má připojené. `assets/` a `media/` mezi nimi nejsou.

## Ověření
Testy (vitest) pro hledání souboru, odmítnutí cesty mimo vault, nepodporovaný formát a zmenšení. Po nasazení otevřít skutečný screenshot přes oba servery.
