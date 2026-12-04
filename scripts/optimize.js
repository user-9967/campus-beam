'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CSS_PATH = path.join(ROOT, 'public', 'styles.css');
const HTML_PATH = path.join(ROOT, 'public', 'index.html');

function minifyCss(css) {
  // Preserve quoted strings (e.g. inline SVG data URLs) while stripping comments & extra whitespace
  const tokens = [];
  let out = css.replace(/(["'])(?:\\.|(?!\1).)*\1/g, (m) => {
    const idx = tokens.length;
    tokens.push(m);
    return `__STR_${idx}__`;
  });

  out = out
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/;\}/g, '}')
    .trim();

  return out.replace(/__STR_(\d+)__/g, (_, i) => tokens[Number(i)]);
}

const rawCss = fs.readFileSync(CSS_PATH, 'utf8');
const minCss = minifyCss(rawCss);
let html = fs.readFileSync(HTML_PATH, 'utf8');

const styleBlock = `<style id="inline-css">${minCss}</style>`;
if (/<style id="inline-css">[\s\S]*?<\/style>/.test(html)) {
  html = html.replace(/<style id="inline-css">[\s\S]*?<\/style>/, () => styleBlock);
} else if (/<link rel="stylesheet" href="\/styles\.css[^"]*">/.test(html)) {
  html = html.replace(/<link rel="stylesheet" href="\/styles\.css[^"]*">/, () => styleBlock);
} else {
  throw new Error('Could not find stylesheet link or inline-css block in public/index.html');
}

// Compact JSON-LD & remove HTML comments cleanly
html = html.replace(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/, (_, json) => {
  try {
    return `<script type="application/ld+json">${JSON.stringify(JSON.parse(json))}</script>`;
  } catch {
    return `<script type="application/ld+json">${json}</script>`;
  }
});
html = html.replace(/<!--[\s\S]*?-->/g, '');

fs.writeFileSync(HTML_PATH, html, 'utf8');
console.log(`Inlined minified CSS (${rawCss.length} B -> ${minCss.length} B) into public/index.html`);
