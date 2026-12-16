// What legitimately varies between runs, masked in a check row's name or group (2026-12-03). Moved out of
// kit/confirm.ts unchanged on 2026-12-04, so that kit/required.ts can use it without an import cycle: the result
// signature (`resultSigOf` in kit/confirm.ts) and the identity of a required assertion (kit/required.ts) mask alike.

/** An 18-character record Id carries a checksum of the case of its first 15: a product or promotion code does not. */
function isRecordId18(s: string): boolean {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  let suffix = "";
  for (let chunk = 0; chunk < 3; chunk++) {
    let bits = 0;
    for (let i = 0; i < 5; i++) if (/[A-Z]/.test(s[chunk * 5 + i]!)) bits |= 1 << i;
    suffix += alphabet[bits];
  }
  return s.slice(15) === suffix;
}

/**
 * A row's name or group with what legitimately varies between runs masked: run ids and run tags
 * (`20261203-180304-ad7a31`, the `_460b93_` in a record name), dates and times, record Ids (18 characters with a
 * valid checksum; 15 characters with a run of zeros, as an Id has), amounts, and numbers of six digits or more that
 * stand alone (quote and order numbers). A code such as `ABC-201190` or `PR00050xBOGOx50PCT` is a stable name of a
 * product or promotion and stays: masking it made rows of different products one (measured on the real runs,
 * 2026-12-03). In a group, also text in double quotes: a group is often the step's name, and a step may name the
 * record it chose by query (`open the account "<name>"`, seen in a real run), which another day is another record.
 */
export function stableText(s: string, o: { quoted?: boolean } = {}): string {
  const t = o.quoted ? s.replace(/"[^"]*"/g, '"…"') : s;
  return t
    .replace(/\b\d{8}-\d{6}(?:-[0-9a-f]{6})?\b/g, "<run>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g, "<date>")
    .replace(/(?<=_)(?=[a-f]*\d)[0-9a-f]{6}(?=_|\b)/g, "<tag>")
    .replace(/\b[A-Za-z0-9]{18}\b/g, (w) => (isRecordId18(w) && /\d/.test(w) ? "<id>" : w))
    .replace(/\b(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{15}\b/g, (w) => (/000/.test(w) ? "<id>" : w))
    .replace(/[$€£]?(?<![\w-])\d[\d,]*\.\d{2}\b/g, "<amount>")
    .replace(/(?<![\w-])\d{6,}(?![\w-])/g, "<n>");
}
