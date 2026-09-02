/**
 * amountInWords.js — amounts spelled out in the INDIAN numbering system.
 *
 * WHY THIS EXISTS
 * ---------------
 * The `number-to-words` package spells numbers on the international scale, so ₹9,00,000
 * came out as "Nine Hundred Thousand Rupees Only". On an Indian offer letter, appointment
 * letter or payslip that is simply wrong — it must read "Nine Lakh Rupees Only". The words
 * line sits directly under a figure printed as ₹9,00,000, so the document contradicted
 * itself in two places on the same page.
 *
 * It was wrong in two implementations at once (`VariableResolver` and the since-retired
 * `incrementLetterTemplate`), and — the part worth remembering — the MOCK context already
 * said "Twelve Lakh Rupees Only". So the block-builder preview showed correct Indian words
 * while every real render produced international ones: exactly the mock-vs-live drift the
 * payslip doc §11a.2 warns about. One implementation now, used by both.
 *
 * Scale: hundred → thousand → lakh (10^5) → crore (10^7). Above 99 crore the crore part
 * recurses ("One Hundred Crore"), which is how Indian English actually reads it.
 */

const ONES = [
    '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
    'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

/** 0–99. Returns '' for 0 so callers can omit the group entirely. */
const twoDigits = (n) => {
    if (n < 20) return ONES[n];
    const t = TENS[Math.floor(n / 10)];
    const o = ONES[n % 10];
    return o ? `${t} ${o}` : t;
};

/** 0–999. */
const threeDigits = (n) => {
    const h = Math.floor(n / 100);
    const rest = n % 100;
    const parts = [];
    if (h) parts.push(`${ONES[h]} Hundred`);
    if (rest) parts.push(twoDigits(rest));
    return parts.join(' ');
};

/**
 * Spell a whole number on the Indian scale. Returns '' for 0.
 * @param {number} n — non-negative integer
 */
export const indianWords = (n) => {
    if (!Number.isFinite(n) || n <= 0) return '';
    const num = Math.floor(n);

    const crore = Math.floor(num / 10000000);
    const lakh = Math.floor((num % 10000000) / 100000);
    const thousand = Math.floor((num % 100000) / 1000);
    const rest = num % 1000;

    const parts = [];
    // Beyond 99 crore the count of crores is itself spelled on the Indian scale, so
    // 1,00,00,00,000 reads "One Hundred Crore" rather than overflowing the table.
    if (crore) parts.push(`${crore > 99 ? indianWords(crore) : twoDigits(crore)} Crore`);
    if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
    if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
    if (rest) parts.push(threeDigits(rest));

    return parts.join(' ');
};

/**
 * The rupee phrase printed on letters and payslips.
 *
 * ROUNDS TO THE NEAREST RUPEE, deliberately: that is the behaviour every existing payslip
 * and letter template already relies on (`net_pay_words`, `offered_ctc_words`), and this
 * change is about the SCALE being wrong, not about introducing paise. Changing rounding
 * here would silently alter documents that are correct today.
 *
 * @param {number} amount
 * @returns {string} e.g. "Nine Lakh Rupees Only"
 */
export const amountToWordsINR = (amount) => {
    const n = Math.round(Number(amount || 0));
    if (!Number.isFinite(n) || n <= 0) return 'Zero Rupees Only';
    return `${indianWords(n)} Rupees Only`;
};

export default amountToWordsINR;
