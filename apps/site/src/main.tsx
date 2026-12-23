import './env.ts'
import '@fontsource-variable/spline-sans'
import '@fontsource-variable/spline-sans-mono'
import './styles.css'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { NAME } from './config.ts'

document.title = `${NAME}: sealed-bid compute on Stellar`
createRoot(document.getElementById('root')!).render(<App />)
