function buildSignature(page: Document) {
  const entry = page.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute('src')
  if (!entry) return null
  const styles = Array.from(page.querySelectorAll('link[rel="stylesheet"][href^="/assets/"]'), (link) => link.getAttribute('href'))
  return [entry, ...styles].join('\n')
}

export function watchAppUpdates(canReload: () => boolean) {
  const current = buildSignature(document)
  if (!current) return
  let checking = false
  let updateAvailable = false
  let reloading = false

  async function check() {
    if (checking || reloading || document.hidden) return
    if (!updateAvailable) {
      checking = true
      const request = new AbortController()
      const timeout = window.setTimeout(() => request.abort(), 12_000)
      try {
        const response = await fetch(location.pathname, { cache: 'no-store', redirect: 'error', signal: request.signal })
        if (!response.ok || !response.headers.get('Content-Type')?.includes('text/html')) return
        const page = new DOMParser().parseFromString(await response.text(), 'text/html')
        const latest = buildSignature(page)
        updateAvailable = Boolean(latest && latest !== current)
      } catch {
        // A temporary network failure can be checked again on the next interval.
      } finally {
        window.clearTimeout(timeout)
        checking = false
      }
    }
    if (updateAvailable && !document.hidden && canReload()) {
      reloading = true
      location.reload()
    }
  }

  window.setInterval(() => void check(), 30_000)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void check() })
  window.addEventListener('pageshow', (event) => { if (event.persisted) void check() })
}
