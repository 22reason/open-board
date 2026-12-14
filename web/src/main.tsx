import { render } from 'preact'
import './styles.css'
import { listen } from './router'
import { App } from './ui/App'

listen()
render(<App />, document.getElementById('app')!)
