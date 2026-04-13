import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import 'katex/dist/katex.min.css'
import { AuthGate } from './components/AuthGate'

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <AuthGate>
            <App />
        </AuthGate>
    </React.StrictMode>
)
