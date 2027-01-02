# InboxPie — Website

A single-page marketing site for InboxPie, built with Vite + React + TypeScript. No external
fonts, CDNs or trackers (on-brand with InboxPie's privacy-first stance).

## Files
- `index.html` — page shell and meta tags
- `src/App.tsx` — the one-pager: galaxy hero, values, analytics (screens slider), intelligence (chat demo),
  models, get started, downloads (Mac/Windows), privacy
- `src/components/Galaxy.tsx` — the animated galaxy behind the hero (canvas; still for reduced motion)
- `src/components/ScreenSlider.tsx` — real app screens from `public/screens/` in a window frame
- `src/components/HeroChat.tsx` — the animated AgentChat example
- `src/index.css` — all styling (white theme, responsive)
- `src/pages.json` — the docs and guides pages: order, title, description. Text in `src/docs/*.md` and `src/guides/*.md`
- `src/components/Docs.tsx` — renders `/docs/...` and `/guides/...`
- `scripts/prerender.mjs` — runs after `vite build`: writes each docs and guide page as real HTML (own title, description,
  link-preview tags, text included) and `sitemap.xml`, so search engines and Reddit/HN/LinkedIn previews see the page
- `public/og.png` — the link-preview image, made from `scripts/og-image.html` (regenerate command inside it)

## Run it
```bash
cd website
npm install
npm run dev       # → http://localhost:5173
npm run build     # static site in dist/ (vite build + prerender)
```

## Deploy (Hostinger)
Upload the **contents** of `dist/` (including the hidden `.htaccess`) to `public_html/`. Every page is a real file, so no
rewrite rules are needed. After deploying, submit `https://inboxpie.com/sitemap.xml` in Google Search Console and Bing
Webmaster Tools. (`netlify.toml` / `vercel.json` are only for those hosts.)

## Adding a guide
Write `src/guides/<slug>.md`, add `{ slug, title, description }` to `guides` in `src/pages.json`, rebuild. The page,
sidebar entry and sitemap entry follow.

## Notes
- Links live in constants at the top of `src/App.tsx` (`GITHUB`, `APP_VERSION`/`DOWNLOADS`, `UPDATE_GUIDE`). Download
  buttons go to the exact files of the `app-v<APP_VERSION>` GitHub release.
- To add a screen to the slider, put the PNG in `public/screens/` and add it to `SCREENS` in `ScreenSlider.tsx`.
