import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import Docs from './components/Docs'

// Docs at /docs/..., guides at /guides/..., the landing page everywhere else.
const path = window.location.pathname

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/^\/(docs|guides)(\/|$)/.test(path) ? <Docs path={path} /> : <App />}
  </StrictMode>,
)
