import { useEffect, useRef, useState } from 'react'

/**
 * The AgentChat example, drawn like the app today: the question, a "Thinking · N steps" bar that ticks through the
 * steps, then the answer card — a counted answer with its bar or line chart, or a summary of what someone said with
 * the emails it came from — and the "View sources" pill. Made-up names, numbers and emails, not anyone's mail.
 * A still frame for reduced motion.
 */

interface Source { from: string; subject: string; date: string }
interface Demo {
  q: string
  steps: string[]
  prose: string
  sources: string
  bars?: Array<[string, number]>
  line?: Array<[string, number]>
  points?: string[]
  emails?: Source[]
}

const DEMOS: Demo[] = [
  {
    q: 'What products have I ordered the most on Instamart?',
    steps: ['Planning', 'Searched all mail — “instamart”, “order”', 'Picked 33 order emails', 'Read “product” from 33 emails', 'Counted in code', 'Composing answer'],
    prose: 'Counted products across 33 order emails. Avocado was ordered most, 4 times; Bananas, Tomatoes and Garlic 3 times each.',
    sources: 'View sources · 33 emails counted',
    bars: [['Avocado', 4], ['Bananas', 3], ['Tomatoes', 3], ['Garlic', 3], ['Milk', 2], ['Ice cream', 2], ['Mint', 2], ['Fresh cream', 1], ['Flour', 1], ['Chocolate', 1]],
  },
  {
    q: 'What are my credit card expenses this year?',
    steps: ['Planning', 'Searched all mail — “credit card”, “statement”, “spent”', 'Picked 41 card emails', 'Read “amount” from 41 emails', 'Added up by month in code', 'Composing answer'],
    prose: 'Your card spending this year totals ₹2,86,450 across 41 emails. November was the highest at ₹38,420; April the lowest at ₹14,980.',
    sources: 'View sources · 41 emails counted',
    line: [['Jan', 21400], ['Feb', 18650], ['Mar', 24300], ['Apr', 14980], ['May', 22760], ['Jun', 26100], ['Jul', 19840], ['Aug', 23500], ['Sep', 20310], ['Oct', 31180], ['Nov', 38420], ['Dec', 25010]],
  },
  {
    q: 'What did David say about the project two weeks ago?',
    steps: ['Planning', 'Searched all mail — “David”, “project”', 'Found 3 emails from David, 14–16 Dec', 'Read the parts about the project', 'Composing answer'],
    prose: 'In three emails between 14 and 16 Dec, David said:',
    points: [
      'The launch moves from 20 Jan to 10 Feb, so QA has two more weeks.',
      'He needs your design sign-off by Friday 19 Dec.',
      'He asked you to share the updated budget before the client call.',
    ],
    sources: 'View sources · 3 emails',
    emails: [
      { from: 'David Chen', subject: 'Re: Project timeline', date: '16 Dec' },
      { from: 'David Chen', subject: 'Design review — need your sign-off', date: '15 Dec' },
      { from: 'David Chen', subject: 'Budget for the client call', date: '14 Dec' },
    ],
  },
]

type Phase = 'ask' | 'think' | 'answer'

/** A monthly line with an area fill, like the app's line charts. */
function LineChart({ data }: { data: Array<[string, number]> }) {
  const w = 520, h = 150, pad = 8
  const max = Math.max(...data.map((d) => d[1])) * 1.1
  const x = (i: number) => pad + (i * (w - pad * 2)) / (data.length - 1)
  const y = (v: number) => h - (v / max) * (h - pad)
  const pts = data.map((d, i) => `${x(i)},${y(d[1])}`).join(' ')
  return (
    <div className="hc-line" role="img" aria-label={data.map((d) => `${d[0]} ${d[1]}`).join(', ')}>
      <svg viewBox={`0 0 ${w} ${h + 22}`} preserveAspectRatio="none">
        {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={w} y1={h * f} y2={h * f} className="hc-grid" />)}
        <polygon points={`${x(0)},${h} ${pts} ${x(data.length - 1)},${h}`} className="hc-area" />
        <polyline points={pts} className="hc-stroke" />
        {data.map((d, i) => <circle key={d[0]} cx={x(i)} cy={y(d[1])} r={3} className="hc-dot" />)}
        <line x1={0} x2={w} y1={h} y2={h} className="hc-axis" />
        {data.map((d, i) => <text key={d[0]} x={x(i)} y={h + 16} textAnchor="middle" className="hc-tick">{d[0]}</text>)}
      </svg>
    </div>
  )
}

export default function HeroChat() {
  const still = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const [d, setD] = useState(0)
  const [phase, setPhase] = useState<Phase>(still ? 'answer' : 'ask')
  const [typed, setTyped] = useState(still ? DEMOS[0].q.length : 0)
  const [step, setStep] = useState(still ? DEMOS[0].steps.length : 0)
  const msgs = useRef<HTMLDivElement>(null)
  const demo = DEMOS[d]

  useEffect(() => {
    if (still) return
    let t: ReturnType<typeof setTimeout>
    if (phase === 'ask') {
      t = typed < demo.q.length ? setTimeout(() => setTyped(typed + 1), 32) : setTimeout(() => setPhase('think'), 400)
    } else if (phase === 'think') {
      t = step < demo.steps.length ? setTimeout(() => setStep(step + 1), 520) : setTimeout(() => setPhase('answer'), 250)
    } else {
      t = setTimeout(() => { setD((d + 1) % DEMOS.length); setTyped(0); setStep(0); setPhase('ask') }, 7000)
    }
    return () => clearTimeout(t)
  }, [still, phase, typed, step, d, demo])

  useEffect(() => { const el = msgs.current; if (el) el.scrollTop = el.scrollHeight }, [phase, step])

  const maxBar = demo.bars ? Math.max(...demo.bars.map((b) => b[1])) : 1

  return (
    <div className="hc-box">
      <div className="hc-head">
        <div className="hc-head-left">
          <div className="hc-head-icon"><img src="/logo.png" width={18} height={18} alt="" /></div>
          <div>
            <div className="hc-head-title">InboxPie AgentChat</div>
            <div className="hc-head-sub">Answers from your own mail, with sources</div>
          </div>
        </div>
        <div className="hc-live"><span className="hc-live-dot" />Example</div>
      </div>

      <div className="hc-msgs" ref={msgs} aria-live="polite">
        <div className="hc-user">{demo.q.slice(0, typed)}</div>

        {phase !== 'ask' && (
          <div className="hc-think">
            <svg viewBox="0 0 20 20" aria-hidden><path d="M10 2.5a5.5 5.5 0 00-3.2 10v2h6.4v-2A5.5 5.5 0 0010 2.5zM7.5 17h5" /></svg>
            <span className="hc-think-label">{phase === 'think' ? (demo.steps[Math.max(0, step - 1)] ?? 'Thinking') + '…' : 'Thinking'}</span>
            <span className="hc-think-count">{step} step{step === 1 ? '' : 's'}</span>
          </div>
        )}

        {phase === 'answer' && (
          <div className="hc-card">
            <p className="hc-prose">{demo.prose}</p>
            {demo.bars && (
              <div className="hc-chart" role="img" aria-label={demo.bars.map((b) => `${b[0]} ${b[1]}`).join(', ')}>
                {demo.bars.map(([label, n], i) => (
                  <div className="hc-bar" key={label}>
                    <i style={{ height: `${(n / maxBar) * 100}%`, animationDelay: `${i * 70}ms` }} />
                    <span>{label}</span>
                  </div>
                ))}
              </div>
            )}
            {demo.line && <LineChart data={demo.line} />}
            {demo.points && <ul className="hc-points">{demo.points.map((p) => <li key={p}>{p}</li>)}</ul>}
            {demo.emails && (
              <div className="hc-emails">
                {demo.emails.map((e) => (
                  <div className="hc-email" key={e.subject}>
                    <span className="hc-email-av">{e.from[0]}</span>
                    <span className="hc-email-main"><b>{e.from}</b><span>{e.subject}</span></span>
                    <span className="hc-email-date">{e.date}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {phase === 'answer' && (
          <span className="hc-sources">
            <svg viewBox="0 0 20 20" aria-hidden><rect x="3" y="4.5" width="14" height="11" rx="2" /><path d="M3.5 6l6.5 5 6.5-5" /></svg>
            {demo.sources}
          </span>
        )}
      </div>

      <div className="hc-input-bar">
        <div className="hc-input-field">Ask about your email…</div>
        <div className="hc-send-btn" aria-hidden>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M4 10h12M10 4l6 6-6 6" /></svg>
        </div>
      </div>
    </div>
  )
}
