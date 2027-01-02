import { useEffect } from 'react'
import Galaxy from './components/Galaxy'
import HeroChat from './components/HeroChat'
import ScreenSlider from './components/ScreenSlider'

// One place for the links. Downloads point at exact files: /releases/latest would be the Thunderbird add-on's release,
// which shares this repo. Bump APP_VERSION (and public/updates.json) with each app release.
const GITHUB = 'https://github.com/AKSarav/InboxPie'
const APP_VERSION = '0.1.0-beta'
const dl = (file: string) => `${GITHUB}/releases/download/app-v${APP_VERSION}/InboxPie-${APP_VERSION}-${file}`
const DOWNLOADS = { macArm: dl('mac-arm64.dmg'), macIntel: dl('mac-x64.dmg'), winX64: dl('win-x64.exe'), winArm: dl('win-arm64.exe') }
const UPDATE_GUIDE = '/docs/updating'
const THUNDERBIRD_ADDON = 'https://addons.thunderbird.net/en-US/thunderbird/addon/inboxpie/'

// Said by real people on r/Thunderbird, quoted word for word; each card links to the post it was said under.
const POST_70K = 'https://www.reddit.com/r/Thunderbird/comments/1tiig1s/i_wanted_a_deep_insights_on_my_70k_emails_before/'
const POST_106 = 'https://www.reddit.com/r/Thunderbird/comments/1y2j6qe/with_170_users_inboxpie_106_is_released_with_new/'
const TESTIMONIALS = [
  { who: 'Card__Player', post: POST_70K, text: 'I love InboxPie and use it often. Keep up the great work!' },
  { who: 'FordPrefect-S', post: POST_106, text: 'Tried it … Very nice work! It will be of great help to clean my inboxes. Thank you' },
  { who: 'robert-berlin-acc', post: POST_70K, text: 'Thanks, this is so satisfying for a statistics-nerd like me :-)' },
  { who: 'Conscious_Glass_8121', post: POST_106, text: 'I added inboxpie very useful' },
]

function Logo({ size = 28 }: { size?: number }) {
  return <img src="/logo.png" width={size} height={size} alt="" className="logo" />
}

const AppleIcon = () => (
  <svg width="14" height="16" viewBox="0 0 814 1000" fill="currentColor" aria-hidden>
    <path d="M788.1 340.9c-5.8 4.5-108.2 62.2-108.2 190.5 0 148.4 130.3 200.9 134.2 202.2-.6 3.2-20.7 71.9-68.7 141.9-42.8 61.6-87.5 123.1-155.5 123.1s-85.5-39.5-164-39.5c-76 0-103.7 40.8-165.9 40.8s-105-42.4-155.5-127.4C46.7 790.7 0 663 0 541.8c0-207.5 135.4-317.3 269-317.3 70.1 0 128.4 46.4 172.5 46.4 42.1 0 108.6-49.6 187-49.6zm-41.2-169.9c31.1-36.9 53.1-88.1 53.1-139.3 0-7.1-.6-14.3-1.9-20.1-50.6 1.9-110.8 33.7-147.1 75.8-28.5 32.4-55.1 83.6-55.1 135.5 0 7.8 1.3 15.6 1.9 18.1 3.2.6 8.4 1.3 13.6 1.3 45.4 0 102.5-30.4 135.5-71.3z"/>
  </svg>
)
const WindowsIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M0 3.4 9.8 2v9.5H0zM11 1.8 24 0v11.4H11zM0 12.6h9.8v9.5L0 20.6zM11 12.6h13V24l-13-1.8z"/>
  </svg>
)
const GitHubIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3"/>
  </svg>
)

export default function App() {
  // Sections below the fold fade in as they scroll into view. Only those are hidden first, so content never depends
  // on the observer firing (anything already on screen, or a browser without it, just shows).
  useEffect(() => {
    if (!('IntersectionObserver' in window)) return
    const io = new IntersectionObserver(entries => entries.forEach(e => {
      if (e.isIntersecting) { e.target.classList.remove('reveal-pending'); io.unobserve(e.target) }
    }), { threshold: 0.12 })
    document.querySelectorAll('.reveal').forEach(el => {
      if (el.getBoundingClientRect().top > window.innerHeight) { el.classList.add('reveal-pending'); io.observe(el) }
    })
    return () => io.disconnect()
  }, [])

  return (
    <div className="page">
      <nav className="nav">
        <div className="nav-inner">
          <a className="brand" href="#top"><Logo /></a>
          <div className="nav-links">
            <a href="#analytics">Analytics</a>
            <a href="#intelligence">Ask your email</a>
            <a href="#start">Get started</a>
            <a href="#privacy">Privacy</a>
            <a href="#download">Thunderbird add-on</a>
            <a href="/docs">Docs</a>
          </div>
          <div className="nav-right">
            <a className="nav-gh" href={GITHUB} target="_blank" rel="noreferrer"><GitHubIcon /> GitHub</a>
            <a className="btn btn-primary btn-sm" href="#download">Download</a>
          </div>
        </div>
      </nav>

      {/* ── Hero: the galaxy ─────────────────────────────────────── */}
      <header className="hero" id="top">
        <Galaxy />
        <div className="hero-veil" aria-hidden />
        <div className="hero-content">
          <div className="wordmark"><Logo size={52} /><span>InboxPie</span></div>
          <p className="wordmark-sub">Email analytics and intelligence</p>
          <h1 aria-label="See more. Ask more. From your inbox.">
            <span className="h1-line" aria-hidden>
              <span className="c-see">See</span> more. <span className="c-ask">Ask</span> more.
              <svg className="h1-spark" viewBox="0 0 24 24" aria-hidden>
                <path d="M10 2.5l1.9 5.6 5.6 1.9-5.6 1.9L10 17.5l-1.9-5.6L2.5 10l5.6-1.9z" />
                <path d="M18.5 14l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z" />
              </svg>
            </span>
            <span className="h1-line h1-box" aria-hidden>from your inbox.</span>
          </h1>
          <ul className="pills">
            <li className="pill pill-free">
              <svg viewBox="0 0 20 20" aria-hidden><path d="M5 10.5l3.2 3L15 7" /></svg>Free
            </li>
            <li className="pill pill-open">
              <svg viewBox="0 0 20 20" aria-hidden><path d="M7.5 6L3.5 10l4 4M12.5 6l4 4-4 4" /></svg>Open source
            </li>
            <li className="pill pill-local">
              <svg viewBox="0 0 20 20" aria-hidden><rect x="4.5" y="9" width="11" height="8" rx="2" /><path d="M7 9V6.5a3 3 0 016 0V9" /></svg>Local — your mail stays on your computer
            </li>
          </ul>
          <p className="hero-sub">
            Visualize, analyze, ask and act on your mail with <b>InboxPie</b>.
          </p>
          <div className="works">
            <span className="works-label">A desktop app that connects to</span>
            <span className="works-item"><img src="/logos/gmail.svg" alt="" width={18} height={18} />Gmail</span>
            <span className="works-item"><img src="/logos/microsoft.svg" alt="" width={16} height={16} />Outlook</span>
            <span className="works-item"><img src="/logos/icloud.svg" alt="" width={18} height={18} />iCloud</span>
            <span className="works-item">
              <svg viewBox="0 0 24 24" width={18} height={18} aria-hidden><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M3.5 7l8.5 6 8.5-6" /></svg>Any IMAP mail
            </span>
          </div>
          <div className="hero-actions">
            <a className="btn btn-primary" href="#download"><AppleIcon /> Download for Mac</a>
            <a className="btn btn-primary" href="#download"><WindowsIcon /> Download for Windows</a>
            <a className="btn btn-ghost" href={GITHUB} target="_blank" rel="noreferrer"><GitHubIcon /> View the code</a>
          </div>
          <div className="proof">
            <a href={GITHUB} target="_blank" rel="noreferrer"><b>★ {__PROOF__.stars}</b> GitHub stars</a>
            <a href={THUNDERBIRD_ADDON} target="_blank" rel="noreferrer"><b>{__PROOF__.tbUsers}</b> people use it daily on Thunderbird</a>
            <a href={THUNDERBIRD_ADDON} target="_blank" rel="noreferrer"><b>{__PROOF__.tbRating}★</b> on Thunderbird Add-ons</a>
          </div>
        </div>
      </header>

      {/* ── Values ───────────────────────────────────────────────── */}
      <section className="values reveal">
        {[
          { t: 'Your mail stays on your computer', d: 'InboxPie keeps its copy of your email on your own disk. There is no InboxPie server and no account to create.' },
          { t: 'Answers you can check', d: 'Every number is counted from your emails, and every answer links to the emails it came from.' },
          { t: 'Your AI, your choice', d: 'Use a model on your own machine, or your own key for OpenAI, Anthropic Claude or Google Gemini.' },
        ].map(v => (
          <div className="value" key={v.t}><h3>{v.t}</h3><p>{v.d}</p></div>
        ))}
      </section>

      {/* ── Analytics: copy left, real screens right ─────────────── */}
      <section className="split split-wide" id="analytics">
        <div className="split-copy reveal">
          <div className="eyebrow">Analytics</div>
          <h2>Use the power of analytics.<br />See your mailbox like never before.</h2>
          <p className="lead">
            Most mail apps give you a list. InboxPie gives you the picture: who writes to you, how much of it you read,
            and what is quietly filling your inbox.
          </p>
          <ul className="ticks">
            <li><b>Who fills your inbox</b> — every sender and domain ranked, with how much of their mail you open.</li>
            <li><b>Subscriptions and newsletters</b> — recurring senders found by how often they write.</li>
            <li><b>Clean up in bulk</b> — select from any chart, review the emails, then move or delete them in one go.</li>
            <li><b>DailyPie and Trends</b> — today’s mail from the people who matter, and how your mail is changing.</li>
          </ul>
        </div>
        <div className="reveal"><ScreenSlider /></div>
      </section>

      {/* ── Intelligence: chat left, tagline right ───────────────── */}
      <section className="split split-tint" id="intelligence">
        <div className="reveal"><HeroChat /></div>
        <div className="split-copy reveal">
          <div className="eyebrow">Intelligence</div>
          <h2>Ask questions.<br />Apply intelligence.</h2>
          <p className="lead">
            Ask in plain words and get an answer, a table or a chart — not a list of search results to dig through.
          </p>
          <ul className="ticks">
            <li><b>Money</b> — what you spent, with whom, month by month.</li>
            <li><b>Reminders</b> — renewals, bills and payments that are coming up.</li>
            <li><b>Follow-ups</b> — what people asked of you, and whether you replied.</li>
            <li><b>Sources on every answer</b> — click through to the emails behind it.</li>
          </ul>
        </div>
      </section>

      {/* ── Models ───────────────────────────────────────────────── */}
      <section className="section reveal" id="models">
        <div className="eyebrow center">Your choice of AI</div>
        <h2 className="center">Choose local models, or bring your own key</h2>
        <p className="lead center narrow">
          InboxPie works with the AI you already trust. Your key stays encrypted on your computer and is only ever sent to
          the provider you picked.
        </p>
        <div className="models">
          {[
            { n: 'Local with Ollama', logo: '/logos/ollama.svg', d: 'Runs entirely on your machine.' },
            { n: 'Anthropic Claude', logo: '/logos/claude.svg', d: 'Use your Anthropic API key.' },
            { n: 'OpenAI', logo: '/logos/openai.svg', d: 'Use your OpenAI API key.' },
            { n: 'Google Gemini', logo: '/logos/gemini.svg', d: 'Use your Google AI key.' },
          ].map(m => (
            <div className="model" key={m.n}>
              <img className="model-logo" src={m.logo} alt="" width={40} height={40} />
              <h3>{m.n}</h3><p>{m.d}</p>
            </div>
          ))}
        </div>
        <p className="center small">Any OpenAI-compatible endpoint works too — including a server you run yourself.</p>
      </section>

      {/* ── What people say ───────────────────────────────────────── */}
      <section className="section reveal" id="people">
        <div className="eyebrow center">What people are saying</div>
        <h2 className="center">Loved by the people who use it</h2>
        <div className="quotes">
          {TESTIMONIALS.map(t => (
            <figure className="quote" key={t.who}>
              <blockquote>“{t.text}”</blockquote>
              <figcaption>
                u/{t.who} · <a href={t.post} target="_blank" rel="noreferrer">on r/Thunderbird</a>
              </figcaption>
            </figure>
          ))}
        </div>
      </section>

      {/* ── Get started ──────────────────────────────────────────── */}
      <section className="section section-tint reveal" id="start">
        <div className="eyebrow center">Get started</div>
        <h2 className="center">Four steps to a second brain</h2>
        <ol className="steps">
          {[
            { t: 'Download and install', d: 'Get the desktop app for Mac or Windows.' },
            { t: 'Connect your mail', d: 'Sign in to Outlook, or add Gmail or any IMAP account.' },
            { t: 'Add your AI key', d: 'In Settings, add your OpenAI, Anthropic or Google key — or pick a local model.' },
            { t: 'Ask away', d: 'Start using your mailbox as your second brain.' },
          ].map((s, i) => (
            <li className="step" key={s.t}><span className="step-n">{i + 1}</span><h3>{s.t}</h3><p>{s.d}</p></li>
          ))}
        </ol>
      </section>

      {/* ── Download ─────────────────────────────────────────────── */}
      <section className="section reveal" id="download">
        <div className="eyebrow center">Download · Desktop app {APP_VERSION.replace("-beta", " Beta")}</div>
        <h2 className="center">Available for Mac and Windows</h2>
        <div className="downloads">
          <div className="dl-card">
            <div className="dl-head"><AppleIcon /> macOS</div>
            <a className="btn btn-primary" href={DOWNLOADS.macArm}>Apple Silicon (M1 and later)</a>
            <a className="btn btn-ghost" href={DOWNLOADS.macIntel}>Intel Mac</a>
            <p className="dl-note">
              First launch: if macOS says it can’t check the app, open <b>System Settings → Privacy &amp; Security</b> and
              click <b>Open Anyway</b>. On Intel Macs everything works except Deep search.
            </p>
          </div>
          <div className="dl-card">
            <div className="dl-head"><WindowsIcon /> Windows <span className="dl-tag">Preview</span></div>
            <a className="btn btn-primary" href={DOWNLOADS.winX64}>Windows (x64)</a>
            <a className="btn btn-ghost" href={DOWNLOADS.winArm}>Windows on ARM</a>
            <p className="dl-note">
              New and not yet widely tested — please <a href={`${GITHUB}/issues/new`} target="_blank" rel="noreferrer">report problems</a>.
              If Windows shows “Windows protected your PC”, click <b>More info → Run anyway</b>.
            </p>
          </div>
        </div>
        <a className="addon" href={THUNDERBIRD_ADDON} target="_blank" rel="noreferrer">
          <img src="/logos/thunderbird.svg" alt="" width={28} height={28} />
          <span><b>Use Thunderbird?</b> Get the InboxPie add-on — PieView, senders, subscriptions and bulk clean-up right inside Thunderbird.</span>
          <span className="addon-go">Get the add-on →</span>
        </a>
        <p className="center small">
          Updating later? Your mail, settings and sign-ins are kept — <a href={UPDATE_GUIDE}>how to update</a>.
        </p>
      </section>

      {/* ── Privacy, plainly ─────────────────────────────────────── */}
      <section className="section section-tint reveal" id="privacy">
        <div className="eyebrow center">Privacy</div>
        <h2 className="center">Private by design</h2>
        <div className="privacy">
          <p className="privacy-lead">Your mail is stored on your own computer. Only three things ever leave it:</p>
          <ul className="privacy-list">
            <li><b>Syncing with your mail provider.</b> InboxPie talks to Gmail, Outlook or your IMAP server to fetch your mail — the same as any mail app.</li>
            <li><b>Short excerpts to the AI you chose.</b> When you ask a question, the AI sees at most 300 characters from each email it needs — never whole emails. With a local model, nothing leaves at all.</li>
            <li><b>A check for updates, once a day.</b> The app asks inboxpie.com if a newer version exists. It sends nothing about you, and you can turn it off in Settings.</li>
          </ul>
          <p className="privacy-foot">No analytics, no tracking, no InboxPie account. And because it is open source, you don’t have to take our word for it.</p>
        </div>
      </section>

      <section className="cta reveal">
        <h2>Start using your mailbox as your second brain.</h2>
        <div className="hero-actions">
          <a className="btn btn-primary" href="#download">Download InboxPie</a>
          <a className="btn btn-ghost" href={GITHUB} target="_blank" rel="noreferrer"><GitHubIcon /> Star on GitHub</a>
        </div>
      </section>

      <footer className="footer">
        <div className="brand"><Logo size={24} /> InboxPie</div>
        <p>Open-source email analytics and intelligence.</p>
        <p className="small">
          Also available: a <a href={THUNDERBIRD_ADDON} target="_blank" rel="noreferrer">Thunderbird add-on</a> and
          a <a href="https://pypi.org/project/inboxpie" target="_blank" rel="noreferrer">command-line tool</a> for Apple Mail.
        </p>
        <p className="small"><a href="/docs/">Documentation</a> · <a href="/guides/">Guides</a> · <a href="/docs/privacy/">Privacy</a> · <a href={`${GITHUB}/issues`} target="_blank" rel="noreferrer">Report a problem</a></p>
        <p className="small">© {new Date().getFullYear()} InboxPie</p>
      </footer>
    </div>
  )
}
