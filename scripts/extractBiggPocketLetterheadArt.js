/**
 * extractBiggPocketLetterheadArt.js — render the client's own letterhead PDF to the two
 * stationery images `setupBiggPocketLetterheads.js` writes into the brand profiles.
 *
 * WHY A RENDER AND NOT A REDRAW
 * -----------------------------
 * `BP Stationary_Letterhead_AW.pdf` (repo root, supplied by the client) is print artwork:
 * every element — the top rule, the logo, the pale monogram down the page, the shaped blue
 * footer band, the tagline, the bottom strip — is vector, and all of its text is outlined.
 * Rendering it at 300 DPI reproduces the sheet exactly. Rebuilding it as HTML/CSS could only
 * ever approximate it, and would not survive the PDF path at all: services/LetterPdf.service.js
 * ignores `position:absolute` and transforms, and accepts raster images only (no SVG).
 *
 * PAGE 1 IS AIM ADVISORY, PAGE 2 IS BIGGPOCKET FINTECH. The two sheets are the same artwork
 * with a different company name in the footer band — one legal entity each, which is why the
 * group's two children get one profile each rather than sharing one.
 *
 * 300 DPI keeps the footer band's 7pt address readable and still lands at ~165 KB per sheet —
 * inside BrandLogoUpload's 200 KB cap, so the same file can be re-uploaded through the
 * Letterheads screen without going through this script.
 *
 * Requires pymupdf (`pip install pymupdf`). Re-run only if the client sends new artwork.
 *
 * Usage: node scripts/extractBiggPocketLetterheadArt.js
 */
import { execFileSync } from 'child_process';
import fs from 'fs';

const SRC = 'D:/SAINT HRMS/BP Stationary_Letterhead_AW.pdf';
const OUT = 'D:/SAINT HRMS/_biggpocket_letterhead';
const DPI = 300;

const PAGES = { 0: 'aim_advisory', 1: 'biggpocket_fintech' };

const py = `
import pymupdf, os
doc = pymupdf.open(r"${SRC}")
os.makedirs(r"${OUT}", exist_ok=True)
for pno, name in ${JSON.stringify(PAGES)}.items():
    pix = doc[int(pno)].get_pixmap(dpi=${DPI})
    path = os.path.join(r"${OUT}", f"{name}_${DPI}dpi.png")
    pix.save(path)
    print(f"{name}: {pix.width}x{pix.height}px  {os.path.getsize(path)//1024} KB  -> {path}")
`;

if (!fs.existsSync(SRC)) {
    console.error(`Source artwork not found: ${SRC}`);
    process.exit(1);
}

console.log(execFileSync('python', ['-c', py], { encoding: 'utf8' }));
