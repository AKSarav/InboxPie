// Runs after `vite build`. Writes every docs and guide page as its own HTML file (dist/docs/<slug>/index.html,
// dist/guides/<slug>/index.html) with its own title, description, canonical URL and link-preview tags, and the page
// text already in the HTML. Search engines and Reddit/HN/LinkedIn/X previews read it without running JavaScript,
// and plain static hosting (Hostinger) serves it with no rewrite rules. React then takes over as usual.
// Also writes dist/sitemap.xml. Page list: src/pages.json (the same list the Docs component uses).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { marked } from 'marked'

const SITE = 'https://inboxpie.com'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const pages = JSON.parse(readFileSync(join(root, 'src/pages.json'), 'utf8'))
const template = readFileSync(join(dist, 'index.html'), 'utf8')
const SECTIONS = [{ key: 'docs', label: 'Docs' }, { key: 'guides', label: 'Guides' }]

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Replaces one tag's value; fails the build if the tag is missing, so a changed index.html can't ship silently wrong pages. */
function set(html, re, value) {
  if (!re.test(html)) throw new Error(`prerender: index.html has no tag matching ${re}`)
  return html.replace(re, (_, a, b) => a + esc(value) + b)
}

function head(html, { title, description, url, type }) {
  html = set(html, /(<title>)[^<]*(<\/title>)/, title)
  html = set(html, /(<meta name="description" content=")[^"]*(")/, description)
  html = set(html, /(<link rel="canonical" href=")[^"]*(")/, url)
  html = set(html, /(<meta property="og:type" content=")[^"]*(")/, type)
  html = set(html, /(<meta property="og:url" content=")[^"]*(")/, url)
  html = set(html, /(<meta property="og:title" content=")[^"]*(")/, title)
  html = set(html, /(<meta property="og:description" content=")[^"]*(")/, description)
  html = set(html, /(<meta name="twitter:title" content=")[^"]*(")/, title)
  html = set(html, /(<meta name="twitter:description" content=")[^"]*(")/, description)
  return html
}

// Same markup as src/components/Docs.tsx, so the page looks right before the script loads and doesn't jump after.
function body(section, page, md) {
  const side = SECTIONS.map((s) => `<div class="docs-side-head">${s.label}</div>` + pages[s.key].map((p) =>
    `<a href="/${s.key}/${p.slug}/"${s.key === section.key && p.slug === page.slug ? ' class="active"' : ''}>${esc(p.title)}</a>`).join('')).join('')
  return `<div class="docs"><nav class="nav"><div class="nav-inner">` +
    `<a class="brand" href="/"><img src="/logo.png" width="28" height="28" alt="InboxPie" class="logo"></a>` +
    `<div class="nav-links"><a href="/docs/">Docs</a><a href="/guides/">Guides</a></div>` +
    `<div class="nav-right"><a class="nav-gh" href="https://github.com/AKSarav/InboxPie" target="_blank" rel="noreferrer">GitHub</a>` +
    `<a class="btn btn-primary btn-sm" href="/#download">Download</a></div></div></nav>` +
    `<div class="docs-body"><aside class="docs-side">${side}</aside><article class="docs-page">${marked.parse(md)}</article></div></div>`
}

function write(rel, html) {
  const file = join(dist, rel, 'index.html')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, html)
}

const urls = [`${SITE}/`]
for (const section of SECTIONS) {
  pages[section.key].forEach((page, i) => {
    const md = readFileSync(join(root, 'src', section.key, `${page.slug}.md`), 'utf8')
    const url = `${SITE}/${section.key}/${page.slug}/`
    let html = head(template, {
      title: `${page.title} · InboxPie ${section.label}`, description: page.description, url,
      type: section.key === 'guides' ? 'article' : 'website',
    })
    if (!html.includes('<div id="root"></div>')) throw new Error('prerender: index.html has no empty <div id="root"></div>')
    html = html.replace('<div id="root"></div>', `<div id="root">${body(section, page, md)}</div>`)
    write(`${section.key}/${page.slug}`, html)
    if (i === 0) write(section.key, html)   // /docs/ and /guides/ show the first page; its canonical points at the page itself
    urls.push(url)
  })
}

const today = new Date().toISOString().slice(0, 10)
writeFileSync(join(dist, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  urls.map((u) => `  <url><loc>${u}</loc><lastmod>${today}</lastmod></url>`).join('\n') + '\n</urlset>\n')
console.log(`prerender: wrote ${urls.length - 1} pages and sitemap.xml`)
