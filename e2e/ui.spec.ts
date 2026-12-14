// The SPA against `wrangler dev`: login, optimistic post, live updates across two people, keyboard.
import { type Browser, expect, type Page, test } from '@playwright/test'
import { person as mint } from './helpers.ts'

const run = Math.random().toString(36).slice(2, 8)

async function signIn(browser: Browser, token: string): Promise<Page> {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto('/')
  await page.getByLabel('Token').fill(token)
  await page.getByLabel('Token').press('Enter')
  await expect(page.locator('.shell')).toBeVisible()
  return page
}

/** Open a channel and wait until the app is ready for keys. */
async function openChannel(page: Page, channel: string) {
  await page.goto(`/b/general/c/${channel}`)
  await expect(page.getByLabel(`New thread in #${channel}`)).toBeVisible()
}

test('login trades the token for a cookie session and lands on a channel', async ({ browser, request }) => {
  const ada = await mint(request, 'ada')
  const page = await signIn(browser, ada.token)
  await expect(page).toHaveURL(/\/b\/general(\/c\/.+)?$/)
  await expect(page.locator('.side-foot .me')).toHaveText(ada.handle)
  const cookies = await page.context().cookies()
  const session = cookies.find((c) => c.name === 'ob_session')
  expect(session?.httpOnly).toBe(true)
  // The SPA never keeps the token itself.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.cookie)
  expect(stored).not.toContain(ada.token)
  // Signing out drops back to the token prompt.
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByLabel('Token')).toBeVisible()
})

test('the SPA ships its CSP and runs under it: sign in, live socket, Markdown post', async ({
  browser,
  request,
}) => {
  const page = await (await browser.newContext()).newPage()
  const violations: string[] = []
  page.on('console', (m) => {
    if (/content security policy/i.test(m.text())) violations.push(m.text())
  })
  const res = await page.goto('/')
  const headers = res!.headers()
  const csp = headers['content-security-policy'] ?? ''
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("frame-ancestors 'none'")
  // Message Markdown links images and media on other https hosts.
  expect(csp).toContain("img-src 'self' https:")
  expect(csp).toContain("media-src 'self' https:")
  expect(headers['x-frame-options']).toBe('DENY')
  expect(headers['x-content-type-options']).toBe('nosniff')
  // A deep link is the index.html fallback, with the same headers.
  expect((await request.get('/b/general/c/anything')).headers()['content-security-policy']).toBe(csp)
  const ada = await mint(request, 'ada')
  await page.getByLabel('Token').fill(ada.token)
  await page.getByLabel('Token').press('Enter')
  await expect(page.locator('.shell')).toBeVisible()
  const channel = `e2e-${run}-csp`
  await openChannel(page, channel)
  // The live socket connects under connect-src 'self'.
  await expect(page.locator('.dot.live')).toBeVisible()
  const box = page.getByLabel(`New thread in #${channel}`)
  await box.fill('**bold** and `code` under the CSP')
  await box.press('Enter')
  const row = page.locator('.row', { hasText: 'under the CSP' })
  await expect(row).not.toHaveClass(/sending/)
  await row.click()
  await expect(page.locator('.msg.root .body strong')).toHaveText('bold')
  expect(violations).toEqual([])
})

test('a post renders before the server answers and becomes the server message in place', async ({
  browser,
  request,
}) => {
  const ada = await mint(request, 'ada')
  const page = await signIn(browser, ada.token)
  const channel = `e2e-${run}-optimistic`
  await openChannel(page, channel)
  await page.route('**/api/board/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await new Promise((r) => setTimeout(r, 2000))
    await route.continue()
  })
  const box = page.getByLabel(`New thread in #${channel}`)
  await box.fill('hello before the server')
  const t0 = Date.now()
  await box.press('Enter')
  const row = page.locator('.row', { hasText: 'hello before the server' })
  await expect(row).toBeVisible({ timeout: 500 })
  expect(Date.now() - t0).toBeLessThan(300)
  await expect(row).toHaveClass(/sending/)
  await row.evaluate((el) => {
    el.setAttribute('data-mark', 'same-node')
  })
  await expect(row).not.toHaveClass(/sending/, { timeout: 5000 })
  await expect(page.locator('.row[data-mark="same-node"]')).toHaveCount(1)
  await expect(row).toHaveAttribute('data-id', /^(?!key:)/)
  await expect(page.locator('.row', { hasText: 'hello before the server' })).toHaveCount(1)
})

test('two people see each other live: post, reply, reaction, label, edit, delete', async ({
  browser,
  request,
}) => {
  const ada = await mint(request, 'ada')
  const bob = await mint(request, 'bob')
  const a = await signIn(browser, ada.token)
  const b = await signIn(browser, bob.token)
  const channel = `e2e-${run}-live`
  await openChannel(a, channel)
  await openChannel(b, channel)
  await expect(a.locator('.dot.live')).toBeVisible()
  await expect(b.locator('.dot.live')).toBeVisible()

  await a.getByLabel(`New thread in #${channel}`).fill('from ada')
  await a.getByLabel(`New thread in #${channel}`).press('Enter')
  await expect(b.locator('.row', { hasText: 'from ada' })).toBeVisible({ timeout: 1500 })

  await b.locator('.row', { hasText: 'from ada' }).click()
  await expect(b).toHaveURL(/\/t\//)
  await b.getByLabel('Reply').fill('reply from bob')
  await b.getByLabel('Reply').press('Enter')
  await expect(a.locator('.row', { hasText: 'from ada' }).locator('.count')).toHaveText('1', {
    timeout: 1500,
  })

  await a.locator('.row', { hasText: 'from ada' }).click()
  const root = a.locator('.msg.root')
  const bRoot = b.locator('.msg.root')
  await root.getByRole('button', { name: 'React' }).click()
  await a.getByLabel('Emoji').fill('eyes')
  await a.getByLabel('Emoji').press('Enter')
  await expect(bRoot.locator('.reaction')).toContainText('1', { timeout: 1500 })

  await root.getByRole('button', { name: 'Label' }).click()
  await a.getByLabel('Labels').fill('status=open')
  await a.getByLabel('Labels').press('Enter')
  await expect(bRoot.locator('.label', { hasText: 'status' })).toBeVisible({ timeout: 1500 })

  await root.getByRole('button', { name: 'Edit' }).click()
  await a.getByLabel('Edit message').fill('from ada, edited')
  await a.getByLabel('Edit message').press('Enter')
  await expect(bRoot.locator('.body')).toHaveText('from ada, edited', { timeout: 1500 })

  await root.getByRole('button', { name: 'Delete' }).click()
  await root.getByRole('button', { name: 'Delete' }).click()
  await expect(bRoot.locator('.body')).toHaveText('Message deleted', { timeout: 1500 })
})

test('keyboard: move, open, reply, react, label, edit, filter, switch, help', async ({
  browser,
  request,
}) => {
  const ada = await mint(request, 'ada')
  const page = await signIn(browser, ada.token)
  const channel = `e2e-${run}-keys`
  await openChannel(page, channel)
  const kb = page.keyboard

  for (const text of ['first thread', 'second thread', 'third thread']) {
    await kb.press('c')
    await kb.type(text)
    await kb.press('Enter')
    await kb.press('Escape')
  }
  await expect(page.locator('.row')).toHaveCount(3)
  await expect(page.locator('.row.sel')).toContainText('third thread')
  await kb.press('j')
  await expect(page.locator('.row.sel')).toContainText('second thread')
  await kb.press('k')
  await kb.press('j')
  await kb.press('j')
  await expect(page.locator('.row.sel')).toContainText('first thread')
  await kb.press('Enter')
  await expect(page).toHaveURL(/\/t\//)

  await kb.press('r')
  await kb.type('a reply by keyboard')
  await kb.press('Enter')
  await kb.press('Escape')
  await expect(page.locator('.msg', { hasText: 'a reply by keyboard' })).toBeVisible()

  await kb.press('j')
  await expect(page.locator('.msg.sel')).toContainText('a reply by keyboard')
  await kb.press('+')
  await kb.type('tada')
  await kb.press('Enter')
  await expect(page.locator('.msg.sel .reaction')).toContainText('🎉')

  await kb.press('l')
  await kb.type('kind=question')
  await kb.press('Enter')
  await expect(page.locator('.msg.sel .label', { hasText: 'kind' })).toBeVisible()

  await kb.press('e')
  await kb.press('End')
  await kb.type(' (edited)')
  await kb.press('Enter')
  await expect(page.locator('.msg.sel .body')).toHaveText('a reply by keyboard (edited)')

  await kb.press('Escape')
  await expect(page).toHaveURL(new RegExp(`/c/${channel}$`))

  await kb.press('/')
  await kb.type('second')
  await expect(page.locator('.row')).toHaveCount(1)
  await kb.press('Escape')
  await kb.press('Escape')
  await expect(page.locator('.row')).toHaveCount(3)

  const other = `e2e-${run}-elsewhere`
  const made = await request.post('/api/board/messages', {
    headers: { authorization: `Bearer ${ada.token}` },
    data: { channel: other, text: 'over here' },
  })
  expect(made.status()).toBe(201)
  await expect(page.locator('.channels a', { hasText: 'elsewhere' })).toBeVisible({ timeout: 1500 })
  await kb.press('ControlOrMeta+k')
  await kb.type('elsewhere')
  await kb.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`))
  await expect(page.locator('.row', { hasText: 'over here' })).toBeVisible()

  await kb.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await kb.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0)
})
