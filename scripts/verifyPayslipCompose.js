/**
 * verifyPayslipCompose.js — static guard for the payslip/tax-slip block composer.
 *
 * Sibling to verifyLetterCompose.js. Needs no database: it composes blocks and renders
 * them against `buildMockContext()`, so it runs anywhere.
 *
 * Two classes of bug this exists to catch, both found by writing it:
 *  1. A renderer's fallback drifting from its catalog `defaultConfig` — the settings panel
 *     displays defaultConfig, so a block stored without that key showed one thing selected
 *     while the document rendered another.
 *  2. A `configFields` entry that changes nothing — a control that lies to the user.
 *
 * Run: npm run verify:payslip-compose
 */

import { renderTemplate } from "../services/TemplateEngine.service.js";
import { buildMockContext } from "../services/VariableResolver.service.js";
import {
  PAYSLIP_BLOCK_CATALOG, composePayslipHtml, validatePayslipBlocks,
  defaultSalarySlipBlocks, defaultTaxSlipBlocks,
} from "../services/PayslipComposer.service.js";

const mock = buildMockContext();
let fail = 0;
const t = (label, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'}  ${label}`); if (!cond) fail++; };

// --- 1. Route/controller import chain actually loads (circular-import / bad-export check)
const routeMod = await import("../routes/Template.route.js");
t("Template.route.js imports cleanly (controller + composer chain)", !!routeMod.default);

// --- 2. `columns` numeric round-trip. The Combobox does a strict === match and passes
// item.value straight through, so a number stays a number. Also test the string case,
// since Mongo Mixed will faithfully store whatever the client sent.
const infoOnly = (config) => [{ key: 'employeeInfoGrid', enabled: true, order: 0, config }];
const oneColNum = composePayslipHtml({ blocks: infoOnly({ columns: 1 }) });
const twoColNum = composePayslipHtml({ blocks: infoOnly({ columns: 2 }) });
const oneColStr = composePayslipHtml({ blocks: infoOnly({ columns: '1' }) });
t("columns:1 (number) renders single-column", !oneColNum.includes('width:50%'));
t("columns:2 (number) renders two-column", twoColNum.includes('width:50%'));
t("columns:'1' (STRING) also renders single-column", !oneColStr.includes('width:50%'));

// --- 3. Combobox "click the selected item again" sends "" — every select field must
// tolerate an empty string without producing broken markup.
const emptied = composePayslipHtml({ blocks: [
  { key: 'letterhead',       enabled: true, order: 0, config: { layout: '' } },
  { key: 'titleBar',         enabled: true, order: 1, config: { style: '', color: '' } },
  { key: 'employeeInfoGrid', enabled: true, order: 2, config: { columns: '', style: '', fields: [] } },
  { key: 'earningsTable',    enabled: true, order: 3, config: { columnStyle: '' } },
  { key: 'deductionsTable',  enabled: true, order: 4, config: {} },
  { key: 'summaryTotals',    enabled: true, order: 5, config: { basis: '', totalLabelSource: '', customLabel: '' } },
  { key: 'taxComputation',   enabled: true, order: 6, config: { tdsGridStyle: '', componentColumns: '' } },
]});
{
  const { html, errors } = renderTemplate('edge-empty', 1, emptied, mock, { isPreview: true });
  t("all-empty-string configs render without errors", errors.length === 0);
  t("all-empty-string configs leak no {{ }}", !(html.match(/\{\{[^}]*\}\}/g) || []).length);
  t("empty totalLabelSource falls back to org label", html.includes('Total Salary'));
}

// --- 4. multiselect: empty fields array must fall back to defaults, not render an empty grid
t("employeeInfoGrid with fields:[] falls back to defaults", emptied.includes('Code'));

// --- 5. XSS: config strings are escaped; merge fields survive escaping
{
  const xss = composePayslipHtml({ blocks: [
    { key: 'titleBar', enabled: true, order: 0, config: { text: '<img src=x onerror=alert(1)> {{pay_month}}' } },
    { key: 'summaryTotals', enabled: true, order: 1, config: { totalLabelSource: 'custom', customLabel: '<script>alert(1)</script>' } },
  ]});
  t("titleBar config HTML is escaped", !xss.includes('<img src=x') && xss.includes('&lt;img'));
  t("customLabel HTML is escaped", !xss.includes('<script>') && xss.includes('&lt;script&gt;'));
  const { html } = renderTemplate('edge-xss', 1, xss, mock, { isPreview: true });
  t("merge field inside escaped config still resolves", html.includes('March'));
}

// --- 6. Colour config must not allow style/attribute injection
{
  const bad = composePayslipHtml({ blocks: [
    { key: 'titleBar', enabled: true, order: 0, config: { style: 'colorBar', color: 'red;background:url(javascript:alert(1))' } },
  ]});
  t("non-hex colour rejected (falls back to default)", !bad.includes('javascript:') && bad.includes('#123a70'));
}

// --- 7. Earnings/Deductions pairing: only when ADJACENT, and each still renders alone
{
  const paired = composePayslipHtml({ blocks: [
    { key: 'earningsTable', enabled: true, order: 0, config: {} },
    { key: 'deductionsTable', enabled: true, order: 1, config: {} },
  ]});
  const split = composePayslipHtml({ blocks: [
    { key: 'earningsTable', enabled: true, order: 0, config: {} },
    { key: 'leaveBalanceTable', enabled: true, order: 1, config: {} },
    { key: 'deductionsTable', enabled: true, order: 2, config: {} },
  ]});
  t("adjacent earnings+deductions pair side-by-side", paired.includes('width:60%') && paired.includes('width:40%'));
  t("non-adjacent do NOT pair", !split.includes('width:60%'));
  t("non-adjacent still renders BOTH tables", split.includes('EARNINGS') && split.includes('DEDUCTIONS'));
  // The pairing consumes the next block by index — make sure it isn't dropped when disabled
  const disabledDed = composePayslipHtml({ blocks: [
    { key: 'earningsTable', enabled: true, order: 0, config: {} },
    { key: 'deductionsTable', enabled: false, order: 1, config: {} },
  ]});
  t("disabled deductions block is excluded, earnings still renders", disabledDed.includes('EARNINGS') && !disabledDed.includes('DEDUCTIONS'));
}

// --- 8. A block stored WITHOUT a key must render the same as one stored WITH that key set
// to the catalog's default. Otherwise the settings panel (which displays defaultConfig)
// shows one thing selected while the document renders another — a silent divergence.
{
  const drifted = [];
  for (const def of PAYSLIP_BLOCK_CATALOG) {
    const bare = composePayslipHtml({ blocks: [{ key: def.key, enabled: true, order: 0, config: {} }] });
    const full = composePayslipHtml({ blocks: [{ key: def.key, enabled: true, order: 0, config: { ...def.defaultConfig } }] });
    if (bare !== full) drifted.push(def.key);
  }
  t(`renderer fallbacks match catalog defaults (drifted: ${drifted.join(', ') || 'none'})`, drifted.length === 0);
}

// --- 8b. Every configField that CAN change output does change output (a control that
// does nothing is a lie to the user). Fields only meaningful under another field's value
// (titleBar.color needs style=colorBar; summaryTotals.customLabel needs
// totalLabelSource=custom) are probed with that prerequisite set.
{
  const PREREQ = {
    'titleBar.color':               { style: 'colorBar' },
    'summaryTotals.customLabel':    { totalLabelSource: 'custom' },
    'summaryTotals.totalLabelSource': { customLabel: 'PROBE_LABEL' },
  };
  const PROBE_VALUE = {
    'titleBar.color': '#ff0000',
  };
  const unread = [];
  for (const def of PAYSLIP_BLOCK_CATALOG) {
    for (const f of def.configFields || []) {
      const id = `${def.key}.${f.key}`;
      const prereq = PREREQ[id] || {};
      let probe = PROBE_VALUE[id];
      if (probe === undefined) {
        if (f.type === 'boolean') probe = def.defaultConfig?.[f.key] === false;
        else if (f.type === 'select') probe = (f.options || []).find(o => String(o) !== String(def.defaultConfig?.[f.key]));
        else if (f.type === 'multiselect') probe = ['name'];
        else probe = 'PROBE_VALUE_XYZ';
      }
      if (probe === undefined) continue;
      const baseCfg = { ...def.defaultConfig, ...prereq };
      const a = composePayslipHtml({ blocks: [{ key: def.key, enabled: true, order: 0, config: baseCfg }] });
      const b = composePayslipHtml({ blocks: [{ key: def.key, enabled: true, order: 0, config: { ...baseCfg, [f.key]: probe } }] });
      if (a === b) unread.push(id);
    }
  }
  t(`every configField affects output (unread: ${unread.join(', ') || 'none'})`, unread.length === 0);
}

// --- 9. Defaults are valid + singleton rules hold for shipped starters
t("defaultSalarySlipBlocks passes validation", validatePayslipBlocks(defaultSalarySlipBlocks()).length === 0);
t("defaultTaxSlipBlocks passes validation", validatePayslipBlocks(defaultTaxSlipBlocks()).length === 0);

// --- 10. Tax blocks render nothing harmful when tax context is ABSENT (Salary Slip preview
// that happens to include a taxComputation block)
{
  const taxNoCtx = composePayslipHtml({ blocks: [{ key: 'taxComputation', enabled: true, order: 0, config: {} }] });
  const { html, errors } = renderTemplate('edge-notax', 1, taxNoCtx, { ...mock, tax: undefined }, { isPreview: true });
  t("taxComputation without tax context: no engine errors", errors.length === 0);
  t("taxComputation without tax context: no leaked {{ }}", !(html.match(/\{\{[^}]*\}\}/g) || []).length);
  t("taxComputation without tax context: no 'undefined'/NaN", !/undefined|NaN|\[object Object\]/.test(html));
}

console.log(fail ? `\n${fail} FAILURE(S)` : "\nALL EDGE-CASE CHECKS PASS");
process.exit(fail ? 1 : 0);
