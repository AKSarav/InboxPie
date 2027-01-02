import { useEffect, useState } from 'react'

/** Real screens from the app, in a window frame, changing every few seconds (paused while hovered). */
const SCREENS = [
  { src: '/screens/dailypie.png', title: 'DailyPie', caption: 'Your day at a glance: mail from the people who matter first, new senders, and a pie of who wrote today.' },
  { src: '/screens/galaxy.png', title: 'Galaxy', caption: 'Everyone who emails you on one map — the bigger the star, the more they send; blue means you read them.' },
  { src: '/screens/pieview.png', title: 'PieView', caption: 'Your mail by year, month and the domains that send it. Click a slice to drill in.' },
  { src: '/screens/by-sender.png', title: 'By Sender', caption: 'Who fills your inbox, ranked, with how much of their mail you actually open.' },
  { src: '/screens/by-domain.png', title: 'By Domain', caption: 'Every company that writes to you, and how many people there do.' },
  { src: '/screens/timeline.png', title: 'Timeline', caption: 'How your mail grows month by month, your unread backlog, and the oldest mail you never opened.' },
  { src: '/screens/trends.png', title: 'Trends', caption: 'This week against the last: how much mail, how much still unread, and who is writing more.' },
  { src: '/screens/subscriptions.png', title: 'Subscriptions', caption: 'Newsletters and recurring senders, found by how often they write — ready to clean up.' },
  { src: '/screens/by-size.png', title: 'By Size', caption: 'What takes up your storage: the biggest emails and the senders behind them.' },
  { src: '/screens/contacts.png', title: 'Contacts', caption: 'Every sender as a directory. Pin the people who matter so they come first.' },
  { src: '/screens/browse.png', title: 'Browse', caption: 'Read and filter all your mail in one place, then select what to review.' },
]

export default function ScreenSlider() {
  const [i, setI] = useState(0)
  const [paused, setPaused] = useState(false)

  useEffect(() => {
    if (paused) return
    const id = setInterval(() => setI(n => (n + 1) % SCREENS.length), 4500)
    return () => clearInterval(id)
  }, [paused])

  return (
    <div className="slider" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <div className="window">
        <div className="window-bar">
          <span className="dot r" /><span className="dot y" /><span className="dot g" />
          <span className="window-title">InboxPie — {SCREENS[i].title}</span>
        </div>
        <div className="window-body">
          {SCREENS.map((s, n) => (
            <img key={s.src} src={s.src} alt={`InboxPie ${s.title} screen`} className={n === i ? 'on' : ''} loading={n ? 'lazy' : 'eager'} />
          ))}
        </div>
      </div>
      <p className="slider-caption">{SCREENS[i].caption}</p>
      <div className="slider-dots" role="tablist" aria-label="App screens">
        {SCREENS.map((s, n) => (
          <button key={s.src} role="tab" aria-selected={n === i} aria-label={s.title} className={n === i ? 'on' : ''} onClick={() => setI(n)} />
        ))}
      </div>
    </div>
  )
}
