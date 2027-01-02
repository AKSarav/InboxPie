import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Social proof is read when the site is built, so visitors' browsers never call GitHub or the add-on store.
// The fallbacks are the last known numbers, used when a build runs offline.
async function json(url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    return res.ok ? await res.json() as Record<string, unknown> : null
  } catch { return null }
}

export default defineConfig(async () => {
  const repo = await json('https://api.github.com/repos/AKSarav/InboxPie')
  const addon = await json('https://addons.thunderbird.net/api/v4/addons/addon/inboxpie/')
  const ratings = (addon?.ratings ?? {}) as { average?: number; count?: number }
  const proof = {
    stars: typeof repo?.stargazers_count === 'number' ? repo.stargazers_count : 44,
    tbUsers: typeof addon?.average_daily_users === 'number' ? addon.average_daily_users : 187,
    tbRating: typeof ratings.average === 'number' && ratings.count ? Math.round(ratings.average * 10) / 10 : 4.5,
  }
  return {
    plugins: [react()],
    build: { outDir: 'dist' },
    define: { __PROOF__: JSON.stringify(proof) },
  }
})
