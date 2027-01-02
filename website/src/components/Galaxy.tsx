import { useEffect, useRef } from 'react'

/**
 * The hero background, drawn like the app's Galaxy view: you in gold at the centre, the domains that email you around
 * you — blue when you read them, purple sometimes, slate rarely — each with its senders fanning out on curved links.
 * Example domains, not anyone's mail. It drifts slowly; a still frame for people who prefer reduced motion.
 */

const READ = { mostly: '#38bdf8', sometimes: '#a78bfa', rarely: '#64748b' } as const
type Read = keyof typeof READ

// [domain, how much of it you read, size (mail volume), senders]
const DOMAINS: Array<[string, Read, number, number]> = [
  ['github.com', 'mostly', 30, 3], ['google.com', 'rarely', 18, 5], ['slack.com', 'sometimes', 13, 5],
  ['microsoft.com', 'sometimes', 12, 5], ['amazon.com', 'mostly', 20, 3], ['linkedin.com', 'rarely', 22, 4],
  ['figma.com', 'sometimes', 12, 4], ['notion.so', 'rarely', 12, 3], ['work.example', 'mostly', 26, 4],
  ['nytimes.com', 'rarely', 16, 2], ['paypal.com', 'mostly', 13, 2], ['medium.com', 'rarely', 14, 2],
  ['zoom.us', 'sometimes', 11, 3], ['family.example', 'mostly', 15, 3], ['booking.com', 'rarely', 12, 3],
  ['stripe.com', 'rarely', 10, 2], ['dropbox.com', 'sometimes', 10, 2], ['uber.com', 'mostly', 11, 2],
  ['substack.com', 'rarely', 13, 3], ['spotify.com', 'sometimes', 10, 2],
]

interface Node { x: number; y: number; r: number; color: string; label?: string; phase: number }
interface Link { a: number; b: number; color: string; bend: number }

/** A fixed layout in unit space (-1…1), so it looks the same on every load. */
function layout(): { nodes: Node[]; links: Link[] } {
  let seed = 3
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  const nodes: Node[] = [{ x: 0, y: 0, r: 20, color: '#f5b83d', label: 'You', phase: 0 }]
  const links: Link[] = []
  DOMAINS.forEach(([label, read, size, senders], i) => {
    const angle = (i / DOMAINS.length) * Math.PI * 2 + rnd() * 0.25
    const dist = 0.3 + rnd() * 0.42
    const color = READ[read]
    const d = nodes.push({ x: Math.cos(angle) * dist, y: Math.sin(angle) * dist, r: size * 0.55, color, label, phase: rnd() * 6 }) - 1
    links.push({ a: 0, b: d, color, bend: (rnd() - 0.5) * 0.5 })
    for (let k = 0; k < senders; k++) {
      const sa = angle + (k - (senders - 1) / 2) * 0.32 + (rnd() - 0.5) * 0.15
      const sd = 0.12 + rnd() * 0.14
      const sReads: Read[] = ['mostly', 'sometimes', 'rarely']
      const s = nodes.push({ x: nodes[d].x + Math.cos(sa) * sd, y: nodes[d].y + Math.sin(sa) * sd, r: 2.6 + rnd() * 2.6,
        color: READ[rnd() < 0.6 ? read : sReads[Math.floor(rnd() * 3)]], phase: rnd() * 6 }) - 1
      links.push({ a: d, b: s, color: nodes[s].color, bend: (rnd() - 0.5) * 0.6 })
    }
  })
  return { nodes, links }
}

export default function Galaxy() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const { nodes, links } = layout()
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let w = 0, h = 0, raf = 0, t = 0, last = performance.now()

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      w = canvas.clientWidth; h = canvas.clientHeight
      canvas.width = w * dpr; canvas.height = h * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (still) draw()
    }

    function draw() {
      if (!ctx) return
      ctx.clearRect(0, 0, w, h)
      // wide screens: the galaxy sits right of the headline; narrow: centred behind it
      const wide = w > 900
      const cx = wide ? w * 0.7 : w / 2, cy = h / 2
      const scale = wide ? Math.min(w * 0.31, h * 0.6) : Math.min(w * 0.62, h * 0.9)
      const spin = t * 0.012
      const cos = Math.cos(spin), sin = Math.sin(spin)
      const pos = nodes.map((n, i) => {
        const bob = i ? Math.sin(t * 0.6 + n.phase) * 0.006 : 0
        const x = n.x * cos - n.y * sin, y = n.x * sin + n.y * cos
        return { x: cx + (x + bob) * scale, y: cy + (y - bob) * scale * 0.82 }
      })

      // curved links, faint, tinted like the node they lead to
      ctx.lineWidth = 1.2
      for (const l of links) {
        const a = pos[l.a], b = pos[l.b]
        const mx = (a.x + b.x) / 2 - (b.y - a.y) * l.bend, my = (a.y + b.y) / 2 + (b.x - a.x) * l.bend
        ctx.strokeStyle = l.color + '55'
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(mx, my, b.x, b.y); ctx.stroke()
      }

      ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
      nodes.forEach((n, i) => {
        const p = pos[i]
        ctx.shadowColor = n.color + (i === 0 ? 'cc' : '88')
        ctx.shadowBlur = n.r > 6 ? n.r * 1.3 : 6
        ctx.fillStyle = n.color
        ctx.beginPath(); ctx.arc(p.x, p.y, n.r, 0, Math.PI * 2); ctx.fill()
        ctx.shadowBlur = 0
        if (n.label) {
          ctx.fillStyle = '#1e293b'
          ctx.fillText(n.label, p.x + n.r + 7, p.y + 4.5)
        }
      })
    }

    const frame = (now: number) => {
      t += Math.min(now - last, 50) / 1000
      last = now
      draw()
      raf = requestAnimationFrame(frame)
    }

    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)
    if (!still) raf = requestAnimationFrame(frame)
    return () => { cancelAnimationFrame(raf); ro.disconnect() }
  }, [])

  return <canvas ref={ref} className="galaxy" aria-hidden />
}
