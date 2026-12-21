const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const escape = (value) =>
  String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function changes(pair) {
  const rows = [];
  for (const [target, props] of Object.entries(pair.base.geometry)) {
    for (const [name, value] of Object.entries(props)) {
      const next = pair.head.geometry[target][name];
      if (!isDeepStrictEqual(value, next))
        rows.push(`${target}.${name}  ${JSON.stringify(value)} → ${JSON.stringify(next)}`);
    }
  }
  return escape(rows.join("\n"));
}

module.exports = function render(output, r) {
  const status = !r.completed ? "incomplete" : r.failures.length ? "FAILED" : "complete";
  const html = [
    `<!doctype html><meta charset="utf-8"><title>Chromium comparison</title>
  <style>body{font:16px system-ui;margin:2em;overflow-wrap:anywhere}pre{white-space:pre-wrap}
  img{width:100%}section{display:flex;gap:1em}section a{flex:1}details{margin:1em 0}
  summary{cursor:pointer}strong{color:#982121}</style>
  <h1>Chromium · ${r.actualPairs} / ${r.expectedPairs} pairs · ${status}</h1>
  <a href="report.json">JSON</a> · ${escape(JSON.stringify(r.versions ?? {}))}
  <p>BASE ${escape(r.base)}<br>HEAD ${escape(r.head)}</p>
  <strong><pre>${escape(r.failures.join("\n"))}</pre></strong>`,
  ];
  for (const item of r.selected) {
    const pair = [...r.pairs, ...r.headOnly].find(
      (p) => p.key === item.key && p.mode === item.mode,
    );
    const { width, size, dark, language } = item.variant;
    const profile = `${language} ${dark ? "dark" : "light"} · ${width}px / ${size}px`;
    const delta = pair?.changedPixels === undefined ? "" : ` · Δ ${pair.changedPixels} px`;
    const equal = pair?.status === "equal";
    html.push(
      `<details ${equal ? "" : "open"}><summary>${item.mode} · ${escape(item.key)} · ${profile} · ${pair?.status ?? "missing"}${delta}</summary>`,
    );
    if (pair) {
      html.push("<section>");
      const frames = equal
        ? { "Before = After": pair.base.file }
        : { Before: pair.base?.file, After: pair.head?.file, Diff: pair.diff };
      for (const [label, file] of Object.entries(frames)) {
        if (file && fs.existsSync(path.join(output, file)))
          html.push(
            `<a href="${file}">${label}<img loading="lazy" alt="${label}" src="${file}"></a>`,
          );
      }
      html.push("</section>");
      if (pair.geometryChanged) html.push(`<pre>${changes(pair)}</pre>`);
    }
    html.push("</details>");
  }
  fs.writeFileSync(path.join(output, "index.html"), html.join("\n"));
};
