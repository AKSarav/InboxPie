import { useEffect } from 'react'
import { marked } from 'marked'
import pages from '../pages.json'

// Page text, bundled at build time. Order, titles and descriptions come from pages.json, which
// scripts/prerender.mjs also reads to write each page as its own HTML file for search engines and link previews.
const docsMd = import.meta.glob('../docs/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const guidesMd = import.meta.glob('../guides/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

const SECTIONS = [
  { key: 'docs', label: 'Docs', pages: pages.docs, md: docsMd },
  { key: 'guides', label: 'Guides', pages: pages.guides, md: guidesMd },
] as const

export default function Docs({ path }: { path: string }) {
  const [, key = 'docs', rawSlug = ''] = path.split('/')
  const section = SECTIONS.find(s => s.key === key) ?? SECTIONS[0]
  const slug = rawSlug || section.pages[0].slug
  const page = section.pages.find(p => p.slug === slug)
  const md = page ? section.md[`../${section.key}/${slug}.md`] : undefined
  useEffect(() => { document.title = `${page ? page.title : 'Not found'} · InboxPie ${section.label}` }, [page, section])

  return (
    <div className="docs">
      <nav className="nav">
        <div className="nav-inner">
          <a className="brand" href="/"><img src="/logo.png" width={28} height={28} alt="InboxPie" className="logo" /></a>
          <div className="nav-links"><a href="/docs/">Docs</a><a href="/guides/">Guides</a></div>
          <div className="nav-right">
            <a className="nav-gh" href="https://github.com/AKSarav/InboxPie" target="_blank" rel="noreferrer">GitHub</a>
            <a className="btn btn-primary btn-sm" href="/#download">Download</a>
          </div>
        </div>
      </nav>
      <div className="docs-body">
        <aside className="docs-side">
          {SECTIONS.map(s => [
            <div key={s.key} className="docs-side-head">{s.label}</div>,
            ...s.pages.map(p => (
              <a key={`${s.key}/${p.slug}`} href={`/${s.key}/${p.slug}/`} className={s === section && p.slug === slug ? 'active' : ''}>{p.title}</a>
            )),
          ])}
        </aside>
        {/* The markdown is ours, bundled at build time, so rendering it as HTML is safe. */}
        <article className="docs-page" dangerouslySetInnerHTML={{
          __html: md ? (marked.parse(md) as string) : '<h1>Page not found</h1><p><a href="/docs/">Back to the docs</a></p>',
        }} />
      </div>
    </div>
  )
}
