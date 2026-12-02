(() => {
  const channel = 'nrave-video-picker-v1'
  const origin = location.origin
  const receive = (event) => event.source === window && event.origin === origin && event.data?.channel === channel
  const send = (data) => window.postMessage({ channel, ...data }, origin)

  window.addEventListener('message', async (event) => {
    if (!receive(event) || event.data.type !== 'open') return
    const { id, provider } = event.data
    const opened = await chrome.runtime.sendMessage({ type: 'open', id, provider }).catch(() => false)
    send({ type: 'opened', id, opened: opened === true })
  })

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return
    if (message.type === 'closed') {
      send(message)
      return
    }
    if (message.type !== 'selected') return
    const respondOnce = (result) => {
      clearTimeout(timeout)
      window.removeEventListener('message', acknowledge)
      respond(result)
    }
    const acknowledge = (event) => {
      if (receive(event) && event.data.type === 'result' && event.data.id === message.id) {
        respondOnce({ received: event.data.received === true, added: event.data.added === true })
      }
    }
    const timeout = setTimeout(() => respondOnce({ received: false }), 20_000)
    window.addEventListener('message', acknowledge)
    send(message)
    return true
  })
})()
