/**
 * VPN-free internal tests for MAB balance & NDRP status parsers/scrapers.
 * Loads the actual functions directly from content/content.js via vm.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "content", "content.js"), "utf8");

function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert(start !== -1, `Could not find function ${name} in content/content.js`);
  let braceStart = src.indexOf("{", start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for function ${name}`);
}

const sandbox = { console };
vm.runInNewContext(
  [
    "function isExtensionChrome(el) { return !!(el && el._isExt); }",
    extractFunction("parseMabBalanceValue"),
    extractFunction("extractInlineLabelValue"),
    extractFunction("scrapeMabBalance"),
    extractFunction("parseNdrpStatusValue"),
    extractFunction("scrapeNdrpStatus"),
  ].join("\n\n"),
  sandbox
);

const { parseMabBalanceValue, scrapeMabBalance, parseNdrpStatusValue, scrapeNdrpStatus } = sandbox;

function mockDoc({ rows = [], dts = [], labels = [], byId = {}, bodyText = "" }) {
  const map = {
    "table tr": rows,
    "dt": dts,
    "label, th, td, span, div, p, b, strong": labels,
    "h1, h2, h3, h4, h5, h6, label, th, td, span, div, p, b, strong": labels,
  };
  return {
    querySelectorAll: (sel) => map[sel] || [],
    getElementById: (id) => byId[id] || null,
    body: { innerText: bodyText, textContent: bodyText },
  };
}

function makeRow(key, val, isExt = false) {
  return {
    _isExt: isExt,
    textContent: `${key} ${val}`,
    innerText: `${key}\t${val}`,
    querySelectorAll: () => [{ textContent: key }, { textContent: val }],
  };
}

// --- MAB Parser Tests ---
assert.strictEqual(parseMabBalanceValue("0").status, "zero_balance");
assert.strictEqual(parseMabBalanceValue("0.00").display, "Zero Balance");
assert.strictEqual(parseMabBalanceValue("₱0.00").status, "zero_balance");
assert.strictEqual(parseMabBalanceValue("PHP 0.00").status, "zero_balance");

const b1 = parseMabBalanceValue("₱1,250.50");
assert.strictEqual(b1.status, "with_balance");
assert.strictEqual(b1.display, "With Balance · ₱1,250.50");

const b2 = parseMabBalanceValue("PHP 25,000.75");
assert.strictEqual(b2.status, "with_balance");
assert.strictEqual(b2.display, "With Balance · ₱25,000.75");

const b3 = parseMabBalanceValue("0.01");
assert.strictEqual(b3.status, "with_balance");
assert.strictEqual(b3.display, "With Balance · ₱0.01");

assert.strictEqual(parseMabBalanceValue("").status, "unknown");
assert.strictEqual(parseMabBalanceValue("N/A").status, "unknown");
assert.strictEqual(parseMabBalanceValue("—").status, "unknown");
assert.strictEqual(parseMabBalanceValue("invalid").status, "unknown");

// --- MAB DOM Scanner Tests ---
assert.strictEqual(
  scrapeMabBalance(mockDoc({ rows: [makeRow("MAB", "₱1,250.00")] })).display,
  "With Balance · ₱1,250.00"
);
assert.strictEqual(
  scrapeMabBalance(mockDoc({ rows: [makeRow("MAB Balance", "0.00")] })).display,
  "Zero Balance"
);
assert.strictEqual(
  scrapeMabBalance(
    mockDoc({
      dts: [
        {
          textContent: "MAB",
          nextElementSibling: { tagName: "DD", textContent: "PHP 500.00" },
        },
      ],
    })
  ).display,
  "With Balance · ₱500.00"
);
// Ignore extension chrome
assert.strictEqual(
  scrapeMabBalance(mockDoc({ rows: [makeRow("MAB", "₱9,999.00", true)] })).status,
  "unknown"
);
// Reserved bonus part in parentheses
const bBonus = parseMabBalanceValue("PHP 365.25 (50.00)");
assert.strictEqual(bBonus.status, "with_balance");
assert.strictEqual(bBonus.display, "With Balance · ₱365.25");

// Body text fallback
assert.strictEqual(
  scrapeMabBalance(mockDoc({ bodyText: "User Overview\nMAB\nPHP 320.25\nDone" })).display,
  "With Balance · ₱320.25"
);
// Real Nano "Main Account Balances" card (plural heading + subtitle + PHP chip)
const nanoCard = {
  innerText: "Main Account Balances\nAccount balances per currency. If there is a reserved bonus part it's shown within parentheses.\nPHP 365.25\nShow all accounts",
  textContent: "Main Account Balances Account balances per currency. If there is a reserved bonus part it's shown within parentheses. PHP 365.25 Show all accounts",
};
assert.strictEqual(
  scrapeMabBalance(
    mockDoc({
      labels: [
        {
          tagName: "H4",
          textContent: "Main Account Balances",
          nextElementSibling: { tagName: "P", textContent: "Account balances per currency. If there is a reserved bonus part it's shown within parentheses." },
          parentElement: nanoCard,
        },
      ],
    })
  ).display,
  "With Balance · ₱365.25"
);
assert.strictEqual(
  scrapeMabBalance(
    mockDoc({
      bodyText: "Main Account Balances\nAccount balances per currency. If there is a reserved bonus part it's shown within parentheses.\nPHP 0.00\nShow all accounts",
    })
  ).display,
  "Zero Balance"
);
assert.strictEqual(
  scrapeMabBalance(
    mockDoc({
      bodyText: "Main Account Balances\nAccount balances per currency. If there is a reserved bonus part it's shown within parentheses.\nPHP 365.25 (50.00)\nShow all accounts",
    })
  ).display,
  "With Balance · ₱365.25"
);
// Missing MAB section
assert.strictEqual(scrapeMabBalance(mockDoc({})).display, "Balance N/A");

// --- NDRP Parser Tests ---
assert.strictEqual(parseNdrpStatusValue("Restricted").status, "restricted");
assert.strictEqual(parseNdrpStatusValue("Restricted").label, "Restricted");
assert.strictEqual(parseNdrpStatusValue("restricted").status, "restricted");
assert.strictEqual(parseNdrpStatusValue("Yes").status, "restricted");
assert.strictEqual(parseNdrpStatusValue("Active").status, "restricted");
assert.strictEqual(parseNdrpStatusValue("TRUE").status, "restricted");

// Critical: "Not Restricted" must NEVER match "Restricted"
assert.strictEqual(parseNdrpStatusValue("Not Restricted").status, "not_restricted");
assert.strictEqual(parseNdrpStatusValue("Not Restricted").label, "Not Restricted");
assert.strictEqual(parseNdrpStatusValue("not restricted").status, "not_restricted");
assert.strictEqual(parseNdrpStatusValue("Unrestricted").status, "not_restricted");
assert.strictEqual(parseNdrpStatusValue("No").status, "not_restricted");
assert.strictEqual(parseNdrpStatusValue("Inactive").status, "not_restricted");
assert.strictEqual(parseNdrpStatusValue("FALSE").status, "not_restricted");

assert.strictEqual(parseNdrpStatusValue("").status, "unknown");
assert.strictEqual(parseNdrpStatusValue("—").label, "NDRP: —");
assert.strictEqual(parseNdrpStatusValue("Pending").status, "unknown");

// --- NDRP DOM Scanner Tests ---
assert.strictEqual(
  scrapeNdrpStatus(mockDoc({ rows: [makeRow("NDRP", "Restricted")] })).label,
  "Restricted"
);
assert.strictEqual(
  scrapeNdrpStatus(mockDoc({ rows: [makeRow("NDRP", "Not Restricted")] })).label,
  "Not Restricted"
);
assert.strictEqual(
  scrapeNdrpStatus(
    mockDoc({
      dts: [
        {
          textContent: "NDRP",
          nextElementSibling: { tagName: "DD", textContent: "Restricted" },
        },
      ],
    })
  ).status,
  "restricted"
);
assert.strictEqual(
  scrapeNdrpStatus(
    mockDoc({
      labels: [
        {
          tagName: "LABEL",
          textContent: "NDRP:",
          htmlFor: "ndrp-field",
        },
      ],
      byId: { "ndrp-field": { value: "Not Restricted" } },
    })
  ).status,
  "not_restricted"
);
// Ignore extension chrome
assert.strictEqual(
  scrapeNdrpStatus(mockDoc({ rows: [makeRow("NDRP", "Restricted", true)] })).status,
  "unknown"
);
// Body text fallback
assert.strictEqual(
  scrapeNdrpStatus(mockDoc({ bodyText: "User Overview\nNDRP: Not Restricted\nAffiliate: ABC" })).label,
  "Not Restricted"
);
// Missing NDRP field
assert.strictEqual(scrapeNdrpStatus(mockDoc({})).status, "unknown");

console.log("PASS: All MAB balance and NDRP status parser/scanner assertions passed.");
