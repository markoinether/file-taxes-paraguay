#!/usr/bin/env node
// Change the marangatu.set.gov.py password end to end, with no step for Marko (2026-12-18).
//
//   node scripts/browser/reset-password.mjs --email <address on the tax profile>
//   node scripts/browser/reset-password.mjs --check-login     # only test the stored password
//
// Marangatu has no change-password page once signed in; the only way is the reset mail.
// Mail to the profile address is forwarded to the organizer's Gmail, where the plain script
// ~/git/marko-organizer/scripts/reset_link.py checks the mail (sender, Gmail's confirmation,
// one https link to marangatu itself) and hands over the link in an owner-only file.
// Neither this script nor any agent reads the mail.
//
// Order, so a failure never locks the account out:
//   1. new random password (24 letters and digits: file-taxes.sh posts it unencoded) into
//      .env.local.new, owner-only; an existing .env.local.new is reused (a resumed run);
//   2. ask the site for the reset mail; wait for reset_link.py to hand over the link;
//   3. open the link (headless), set the new password, require the site's success text;
//   4. keep .env.local as .env.local.bak-<timestamp>, atomically replace it with .env.local.new;
//   5. sign in with the stored copy (the old file is kept as .bak either way, since the site
//      already holds the new password once it confirmed the change).
// No secret is printed. Headless throughout: no window on Marko's desktop.
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import fs from 'node:fs'

// Playwright diagnostics include navigation URLs and values passed to fill().
delete process.env.DEBUG
delete process.env.DEBUG_FILE
delete process.env.PWDEBUG
const { chromium } = await import('playwright-core')

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ENV = join(REPO, '.env.local'), NEW = ENV + '.new'
const ORIGIN = 'https://marangatu.set.gov.py'
const RESET_LINK = join(homedir(), 'git/marko-organizer/scripts/reset_link.py')
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null }

function readSecure(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new Error(`${file} must be a regular owner-only file (0600)`)
    return fs.readFileSync(fd, 'utf8')
  } finally { fs.closeSync(fd) }
}
const field = (text, k) => {
  const [m, duplicate] = text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${k}=(.*)$`, 'gm'))
  if (!m) throw new Error(`${k} missing`)
  if (duplicate) throw new Error(`multiple ${k} assignments`)
  let v = m[1].trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
  return v
}

function newPassword() {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    const p = Array.from({ length: 24 }, () => a[randomInt(a.length)]).join('')
    if (/[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p)) return p
  }
}

function pending() {
  if (fs.existsSync(NEW)) { console.log('reusing the pending password file from an earlier run'); return readSecure(NEW) }
  const text = readSecure(ENV)
  const out = text.replace(/^(\s*(?:export\s+)?PASSWORD=).*$/m, (_, k) => `${k}"${newPassword()}"`)
  if (out === text) throw new Error('no PASSWORD line in .env.local')
  const fd = fs.openSync(NEW, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
  try { fs.writeFileSync(fd, out); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  console.log('new password generated (pending file, owner-only)')
  return readSecure(NEW)
}

async function withPage(fn) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage()
    return await fn(page)
  } catch {
    // Browser errors can contain the reset link or a password in the call log.
    throw new Error('browser step failed or the site response could not be verified')
  } finally { await browser.close().catch(() => {}) }
}

const loginWorks = (user, pass) => withPage(async page => {
  await page.goto(ORIGIN + '/eset/login', { waitUntil: 'networkidle', timeout: 60000 })
  if (new URL(page.url()).origin !== ORIGIN) throw new Error('redirected off the site')
  await page.locator('#usuario').fill(user)
  await page.locator('#clave').fill(pass)
  await page.getByRole('button', { name: 'ACCEDER' }).click()
  await page.waitForLoadState('networkidle').catch(() => {})
  await page.waitForTimeout(2500)
  const u = new URL(page.url())
  if (u.origin !== ORIGIN) throw new Error('redirected off the site')
  if (u.pathname.includes('/login')) return { ok: false, why: u.searchParams.get('login_error') === '2' ? 'captcha required' : 'login refused' }
  if (!(await page.content()).includes('/eset/logout')) return { ok: false, why: 'sign-in not confirmed' }
  return { ok: true }
})

async function requestMail(user, email) {
  return withPage(async page => {
    await page.goto(ORIGIN + '/eset/login', { waitUntil: 'networkidle', timeout: 60000 })
    if (new URL(page.url()).origin !== ORIGIN) throw new Error('redirected off the site')
    await page.getByRole('button', { name: /Olvidó su contraseña/ }).click()
    if (new URL(page.url()).origin !== ORIGIN) throw new Error('redirected off the site')
    await page.locator('#usuarioRecuperar').fill(user)
    await page.locator('#claveRecuperar').fill(email)
    const requestedAt = Date.now()
    await page.getByRole('button', { name: 'RECUPERAR' }).click()
    await page.waitForLoadState('networkidle').catch(() => {})
    await page.waitForTimeout(3000)
    if (new URL(page.url()).origin !== ORIGIN || !/Solicitud enviada exitosamente/i.test(await page.locator('body').innerText())) throw new Error('the site did not confirm the reset request')
    return requestedAt
  })
}

function waitForLink(dir, requestedAt) {
  const out = join(dir, 'link')
  for (let i = 0; i <= 20; i++) {
    if (i) execFileSync('sleep', ['30'])
    try {
      // Fractional minutes: only mail that arrived after this run's request counts, since
      // an earlier reset link is already used up.
      const minutes = String((Date.now() - requestedAt) / 60000)
      execFileSync('python3', [RESET_LINK, 'fetch', 'marangatu', '--out', out, '--minutes', minutes],
        { stdio: ['ignore', 'pipe', 'pipe'] })
      return out
    } catch (e) {
      const msg = String(e.stdout || '')
      if (!/no reset mail/.test(msg)) throw new Error('reset_link.py failed or refused the mail')
    }
  }
  throw new Error('no reset mail arrived within 10 minutes')
}

async function setPassword(linkFile, user, pass) {
  const link = readSecure(linkFile).trim()
  const u = new URL(link)
  if (u.protocol !== 'https:' || u.origin !== ORIGIN || u.username || u.password) throw new Error('unexpected link host')
  await withPage(async page => {
    await page.goto(link, { waitUntil: 'networkidle', timeout: 60000 })
    if (new URL(page.url()).origin !== ORIGIN) throw new Error('redirected off the site')
    const box = page.locator('input[name=usuario]:visible')
    if (await box.count()) {
      const current = await box.first().inputValue()
      if (current && current !== user) throw new Error('unexpected account on reset form')
      if (!current) await box.first().fill(user)
    }
    await page.locator('input[name=clave]').fill(pass)
    await page.locator('input[name=confirmacion]').fill(pass)
    await page.locator('button[name=modificar]').click()
    await page.waitForLoadState('networkidle').catch(() => {})
    await page.waitForTimeout(3000)
    if (new URL(page.url()).origin !== ORIGIN || !/Clave modificada exitosamente/i.test(await page.locator('body').innerText())) throw new Error('the site did not confirm the new password')
  })
}

async function main() {
  const env = readSecure(ENV)
  const user = field(env, 'USERNAME')
  if (process.argv.includes('--check-login')) {
    const r = await loginWorks(user, field(env, 'PASSWORD'))
    console.log(r.ok ? 'login ok' : 'login failed: ' + r.why)
    return r.ok ? 0 : 1
  }
  const email = arg('--email')
  if (!email) throw new Error('--email <address on the tax profile> is required')
  fs.accessSync(RESET_LINK, fs.constants.R_OK)
  const next = pending()
  const pass = field(next, 'PASSWORD')
  if (pass === field(env, 'PASSWORD')) throw new Error('pending password is the current password')
  if (!/^[A-Za-z0-9]{24}$/.test(pass) || next !== env.replace(/^(\s*(?:export\s+)?PASSWORD=).*$/m, (_, k) => `${k}"${pass}"`))
    throw new Error('pending file is incomplete or does not match .env.local')
  const requestedAt = await requestMail(user, email)
  console.log('reset mail requested; waiting for reset_link.py')
  const dir = fs.mkdtempSync(join(fs.realpathSync('/tmp'), 'mg-reset-'))
  fs.chmodSync(dir, 0o700)
  let bak
  try {
    const linkFile = waitForLink(dir, requestedAt)
    if (readSecure(ENV) !== env || readSecure(NEW) !== next) throw new Error('settings changed while waiting for reset mail')
    await setPassword(linkFile, user, pass)
    if (readSecure(ENV) !== env || readSecure(NEW) !== next) throw new Error('site confirmed the new password but settings changed during reset; files left in place')
    bak = `${ENV}.bak-${new Date().toISOString().replace(/:/g, '-')}`
    fs.linkSync(ENV, bak)
    fs.renameSync(NEW, ENV)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  console.log('site confirmed the new password')
  const stored = readSecure(ENV)
  const r = await loginWorks(field(stored, 'USERNAME'), field(stored, 'PASSWORD'))
  // The site already holds the new password, so the stored copy stays new either way;
  // the previous file is kept for Marko to compare.
  if (!r.ok) throw new Error(`the site confirmed the new password but the test sign-in failed (${r.why}); .env.local holds the new password, ${bak.split('/').pop()} the old one`)
  console.log(`RESULT: OK: new password set and stored; previous settings in ${bak.split('/').pop()}`)
  return 0
}

main().then(code => process.exit(code), e => { console.error('RESULT: FAILED: ' + e.message); process.exit(1) })
