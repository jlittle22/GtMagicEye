// Compiles PRIVACY.md (the single source of truth) into the styled static
// HTML page at server/public/privacy.html so the repository policy and the
// hosted /privacy endpoint can never drift out of sync.
const fs = require("fs");
const path = require("path");

const srcPath = path.join(__dirname, "PRIVACY.md");
const outPath = path.join(__dirname, "server", "public", "privacy.html");

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInline(raw) {
  // Split out inline code spans first so markdown characters inside backticks
  // aren't interpreted as emphasis or links.
  const parts = raw.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`")) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      let out = escapeHtml(part);
      // Markdown links: [label](url) — keep mailto: links same-tab so they
      // open the mail client cleanly without flashing an empty browser tab.
      out = out.replace(
        /\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g,
        (_, label, href) =>
          href.startsWith("mailto:")
            ? `<a href="${href}">${label}</a>`
            : `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
      );
      // Bold (**...**)
      out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      // Italic (*...*)
      out = out.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1<em>$2</em>");
      return out;
    })
    .join("");
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function markdownToHtml(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let title = "Privacy Policy — GT Magic Eye";
  let lastUpdated = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Top-level heading (# ...)
    if (trimmed.startsWith("# ")) {
      title = trimmed.slice(2).trim();
      i++;
      continue;
    }

    // Metadata line right below H1: **Last updated:** YYYY-MM-DD
    const updatedMatch = trimmed.match(/^\*\*Last updated:\*\*\s*(.+)$/);
    if (updatedMatch && !lastUpdated) {
      lastUpdated = updatedMatch[1].trim();
      i++;
      continue;
    }

    // Section headings (## / ###)
    if (trimmed.startsWith("### ")) {
      blocks.push(`    <h3>${renderInline(trimmed.slice(4).trim())}</h3>`);
      i++;
      continue;
    }
    if (trimmed.startsWith("## ")) {
      blocks.push(`    <h2>${renderInline(trimmed.slice(3).trim())}</h2>`);
      i++;
      continue;
    }

    // Tables
    if (trimmed.startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = headers.map((h) => `<th>${renderInline(h)}</th>`).join("");
      const tbody = rows
        .map((r) => `        <tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
        .join("\n");
      blocks.push(
        `    <div class="table-wrap">\n      <table>\n        <thead><tr>${thead}</tr></thead>\n        <tbody>\n${tbody}\n        </tbody>\n      </table>\n    </div>`
      );
      continue;
    }

    // Unordered lists (- ...)
    if (trimmed.startsWith("- ")) {
      const items = [];
      while (i < lines.length && lines[i].trim().startsWith("- ")) {
        let itemText = lines[i].trim().slice(2).trim();
        i++;
        while (
          i < lines.length &&
          lines[i].startsWith("  ") &&
          !lines[i].trim().startsWith("- ")
        ) {
          itemText += " " + lines[i].trim();
          i++;
        }
        items.push(`      <li>${renderInline(itemText)}</li>`);
      }
      blocks.push(`    <ul>\n${items.join("\n")}\n    </ul>`);
      continue;
    }

    // Paragraph (join wrapped lines until blank line or block start)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith("- ") &&
      !(lines[i].trim().startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(`    <p>${renderInline(paraLines.join(" "))}</p>`);
  }

  return { title, lastUpdated, bodyHtml: blocks.join("\n\n") };
}

function buildHtml({ title, lastUpdated, bodyHtml }) {
  return `<!doctype html>
<!-- GENERATED FILE — DO NOT EDIT DIRECTLY. Edit PRIVACY.md and run \`npm run build:privacy\`. -->
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>GT Magic Eye — Privacy Policy</title>
    <link rel="icon" type="image/png" href="/favicon.png" />
    <style>
      html {
        background: #121313;
      }
      body {
        font: 15px/1.6 sans-serif;
        max-width: 720px;
        margin: 60px auto;
        padding: 0 20px 60px;
        background: #121313;
        color: #ddd;
      }
      img {
        width: 160px;
        height: auto;
        display: block;
        margin: 0 auto 24px;
      }
      h1 {
        color: #fff;
        font-size: 22px;
        text-align: center;
        margin-bottom: 4px;
      }
      .updated {
        text-align: center;
        color: #888;
        font-size: 13px;
        margin-bottom: 36px;
      }
      h2 {
        color: #8bc948;
        font-size: 17px;
        margin-top: 34px;
        margin-bottom: 8px;
      }
      h3 {
        color: #e6f2d9;
        font-size: 15px;
        margin-top: 20px;
        margin-bottom: 6px;
      }
      p,
      li {
        color: #ccc;
      }
      ul {
        padding-left: 20px;
      }
      li {
        margin-bottom: 6px;
      }
      a {
        color: #8bc948;
      }
      strong {
        color: #eee;
      }
      code {
        background: #1f2020;
        padding: 1px 5px;
        border-radius: 3px;
        font-size: 13px;
      }
      .table-wrap {
        overflow-x: auto;
        margin: 14px 0 18px;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 13.5px;
      }
      th,
      td {
        text-align: left;
        vertical-align: top;
        padding: 8px 10px;
        border: 1px solid #2b2d2d;
      }
      th {
        background: #1b1d1d;
        color: #fff;
        font-weight: 600;
      }
      td {
        color: #ccc;
      }
      .back {
        display: block;
        text-align: center;
        margin-top: 40px;
        font-size: 13px;
      }
    </style>
  </head>
  <body>
    <img src="/logo.png" alt="Grass Touchers" />
    <h1>${escapeHtml(title)}</h1>
    ${lastUpdated ? `<div class="updated">Last updated: ${escapeHtml(lastUpdated)}</div>` : ""}

${bodyHtml}

    <a class="back" href="/">&larr; Back to GT Magic Eye</a>
  </body>
</html>
`;
}

const markdown = fs.readFileSync(srcPath, "utf8");
const rendered = buildHtml(markdownToHtml(markdown));
fs.writeFileSync(outPath, rendered);
console.log("Privacy policy HTML written: server/public/privacy.html");
