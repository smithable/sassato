export const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

const webAddress = /https?:\/\/[^\s<>"'`]+/i;

/** Bare web addresses remain clickable in prose. */
export function linked(text) {
  return String(text).split(new RegExp(`(${webAddress.source})`, "i")).map((part, index) => {
    if (index % 2 === 0) return escape(part);
    let address = part.replace(/[.,;:!?*]+$/, "");
    while (address.endsWith(")") && address.split("(").length < address.split(")").length) {
      address = address.slice(0, -1).replace(/[.,;:!?*]+$/, "");
    }
    const rest = escape(part.slice(address.length));
    return URL.canParse(address) ? anchor(address, escape(address)) + rest : escape(part);
  }).join("");
}

const anchor = (address, label) => `<a href="${escape(address)}" rel="noopener noreferrer">${label}</a>`;

function linkAddress(value) {
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return null;
  if (/^https?:\/\//i.test(value)) {
    const url = URL.parse(value);
    return url && !url.username && !url.password ? url.href : null;
  }
  if (value.startsWith("#")) return value;
  const local = "http://localhost";
  if (value.startsWith("/") && !value.startsWith("//") && URL.parse(value, local)?.origin === local) return value;
  return null;
}

/** All user text reaches an escape call. Only recognised syntax supplies tags or attributes. */
function inline(line, allowLinks = true, depth = 0) {
  if (depth >= 12) return escape(line);
  const formatting = /\\([\\`*_[\]()|!<>])|(`+)(.*?)\2|(!?)\[([^\[\]\n]+)\]\(((?:[^\s()]|\([^()\n]*\))+)\)|(\*\*\*|___|\*\*|__|\*|_)(?=\S)(.+?)(?<=\S)\7(?![*_])/;
  // Match a URL from its start, before any emphasis inside its path can be considered.
  const pattern = new RegExp(`${formatting.source}|(${webAddress.source})`, "gi");
  let html = "", at = 0;
  for (const match of line.matchAll(pattern)) {
    const [token, literal, ticks, code, image, label, address, marker, emphasis, bare] = match;
    html += escape(line.slice(at, match.index));
    at = match.index + token.length;
    if (literal) html += escape(literal);
    else if (ticks) html += `<code>${escape(code)}</code>`;
    else if (image === "!") html += escape(label);
    else if (label) {
      const href = allowLinks && linkAddress(address);
      html += href ? anchor(href, inline(label, false, depth + 1)) : escape(token);
    } else if (bare) html += allowLinks ? linked(bare) : escape(bare);
    else if (marker.startsWith("_") && /\w/.test(line[match.index - 1] ?? "") && /\w/.test(line[at] ?? "")) {
      html += escape(token);
    } else {
      const content = inline(emphasis, allowLinks, depth + 1);
      html += marker.length === 3 ? `<strong><em>${content}</em></strong>`
        : marker.length === 2 ? `<strong>${content}</strong>` : `<em>${content}</em>`;
    }
  }
  return html + escape(line.slice(at));
}

const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/;
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const quote = /^ {0,3}>[ \t]?/;
const item = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+)(\S.*)$/;
const blank = (line) => !line?.trim();
const indent = (prefix) => prefix.replace(/\t/g, "    ").length;
const ordered = (mark) => /^\d/.test(mark);
const paragraph = (lines) => `<p>${lines.map((line) => inline(line)).join("<br>\n")}</p>`;

function cells(line) {
  const values = [""];
  const text = line.trim();
  // Backslash escapes and code spans keep their internal pipes.
  for (const [part] of text.matchAll(/\\.|(`+).*?\1|\||[^\\`|]+|[\\`]/g)) {
    if (part === "|") values.push("");
    else values[values.length - 1] += part;
  }
  if (text.startsWith("|")) values.shift();
  if (text.endsWith("|") && values.at(-1) === "") values.pop();
  return values.map((value) => value.trim());
}

function tableStart(lines, i) {
  const first = lines[i], next = lines[i + 1];
  if (!first?.includes("|") || !next?.includes("|")) return false;
  const top = cells(first), divider = cells(next);
  return top.length > 0 && top.length === divider.length && divider.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function listBlock(lines, start, depth) {
  const first = item.exec(lines[start]);
  const margin = indent(first[1]), numbers = ordered(first[2]);
  const tag = numbers ? "ol" : "ul";
  const opening = numbers && parseInt(first[2], 10) !== 1 ? `<ol start="${parseInt(first[2], 10)}">` : `<${tag}>`;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const row = item.exec(lines[i]);
    if (!row || indent(row[1]) !== margin || ordered(row[2]) !== numbers) break;
    const prefix = margin + row[2].length + indent(row[3]);
    const contents = [row[4]];
    i++;
    while (i < lines.length) {
      if (blank(lines[i])) {
        if (i + 1 >= lines.length || indent(/^[ \t]*/.exec(lines[i + 1])[0]) <= margin) break;
        contents.push("");
      } else {
        const line = lines[i].replace(/^\t+/, (tabs) => tabs.replace(/\t/g, "    "));
        const spaces = indent(/^[ \t]*/.exec(line)[0]);
        if (spaces <= margin) break;
        contents.push(line.slice(Math.min(prefix, spaces)));
      }
      i++;
    }
    items.push(`<li>${blocks(contents, depth + 1).map((block) => block.html).join("")}</li>`);
    while (i < lines.length && blank(lines[i])) i++;
  }
  return { end: i, html: opening + items.join("") + `</${tag}>` };
}

function blocks(lines, depth = 0) {
  if (depth >= 12) return [{ start: 0, end: lines.length, plain: true, html: paragraph(lines) }];
  const output = [];
  let i = 0;
  while (i < lines.length) {
    if (blank(lines[i])) { i++; continue; }
    const start = i;
    const code = fence.exec(lines[i]), title = heading.exec(lines[i]);
    let html, plain = false;
    if (code) {
      const close = new RegExp("^ {0,3}" + code[1][0] + "{" + code[1].length + ",}[ \\t]*$");
      i++;
      while (i < lines.length && !close.test(lines[i])) i++;
      html = `<pre><code>${escape(lines.slice(start + 1, i).join("\n"))}</code></pre>`;
      if (i < lines.length) i++;
    } else if (title) {
      const level = title[1].length;
      html = `<h${level}>${inline(title[2].replace(/[ \t]+#+[ \t]*$/, ""))}</h${level}>`;
      i++;
    } else if (quote.test(lines[i])) {
      while (i < lines.length && quote.test(lines[i])) i++;
      const nested = lines.slice(start, i).map((line) => line.replace(quote, ""));
      html = `<blockquote>${blocks(nested, depth + 1).map((block) => block.html).join("")}</blockquote>`;
    } else if (item.test(lines[i])) {
      const list = listBlock(lines, i, depth);
      html = list.html;
      i = list.end;
    } else if (tableStart(lines, i)) {
      const top = cells(lines[i]);
      const titles = top.map((cell) => `<th scope="col">${inline(cell)}</th>`).join("");
      const rows = [];
      i += 2;
      while (!blank(lines[i]) && lines[i].includes("|")) {
        const row = cells(lines[i++]);
        rows.push(`<tr>${top.map((_, column) => `<td>${inline(row[column] ?? "")}</td>`).join("")}</tr>`);
      }
      html = `<div class="markdown-table"><table><thead><tr>${titles}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
    } else {
      i++;
      while (!blank(lines[i]) && !fence.test(lines[i]) && !heading.test(lines[i]) &&
             !quote.test(lines[i]) && !item.test(lines[i]) && !tableStart(lines, i)) i++;
      plain = true;
      html = paragraph(lines.slice(start, i));
    }
    output.push({ start, end: i, plain, html });
  }
  return output;
}

const linesOf = (text) => String(text ?? "").split(/\r\n?|\n/);

export function markdown(text) {
  return blocks(linesOf(text)).map((block) => block.html).join("");
}

/** Fold long messages without splitting a fence, a list, a quote or a table. */
export function foldedMarkdown(lines, end) {
  const rendered = blocks(lines);
  const before = [], after = [];
  for (const block of rendered) {
    if (block.start >= end) after.push(block.html);
    else if (block.end <= end) before.push(block.html);
    else if (block.plain) {
      before.push(paragraph(lines.slice(block.start, end)));
      after.push(paragraph(lines.slice(end, block.end)));
    } else {
      before.push(block.html);
      end = block.end;
    }
  }
  return { before: before.join(""), after: after.join(""), end };
}
