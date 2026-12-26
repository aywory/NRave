import { messageOf, post } from './api.js'
import { roomMemberName } from './room-members.js'
import type { Member, Presence, Role } from './room-protocol.js'
import { element } from './site-shell.js'
import type { PlayerView } from './sync.js'

export const participantsMarkup = `<dialog id="participants" class="transfer-room-dialog" aria-labelledby="participants-title">
  <div class="dialog-header"><h2 id="participants-title">Участники</h2>
    <button class="button secondary" id="dismiss-participants" type="button" aria-label="Закрыть список участников" autofocus>×</button>
  </div>
  <p id="participants-media"></p>
  <ul id="participant-list"></ul>
  <button class="button secondary" id="revoke-invite" type="button" hidden>Отозвать ссылку</button>
  <div id="participant-confirm" hidden>
    <p id="participant-question"></p>
    <button class="button secondary" id="cancel-participant-action" type="button">Отмена</button>
    <button class="button primary" id="confirm-participant-action" type="button">Подтвердить</button>
  </div>
  <p id="participant-notice" role="status" hidden></p>
</dialog>`

function playbackLabel(member: Member, view: PlayerView) {
  if (!member.online) return member.role === 'host' ? 'Не в сети' : 'Место сохранено'
  if (member.hidden) return 'Вкладка в фоне'
  if (member.issue === 'error') return 'Ошибка плеера'
  if (member.issue === 'ad') return 'Реклама'
  if (member.issue === 'loading') return 'Загрузка видео'
  if (view.waitingToStart?.includes(member.role)) return 'Готовит плеер'
  return member.ready ? 'Готов к просмотру' : 'В сети'
}

export function bindParticipants(roomId: string, role: Role, clearInvite: () => void) {
  const dialog = element<HTMLDialogElement>('participants')
  const list = element('participant-list')
  const revoke = element<HTMLButtonElement>('revoke-invite')
  const panel = element('participant-confirm')
  const confirm = element<HTMLButtonElement>('confirm-participant-action')
  const cancel = element<HTMLButtonElement>('cancel-participant-action')
  const notice = element('participant-notice')
  let selected: Role | null = null
  let lastRows = ''

  function reset() {
    selected = null
    panel.hidden = true
    notice.hidden = true
  }
  function ask(target?: Role, name?: string) {
    if (confirm.disabled) return
    selected = target ?? null
    notice.hidden = true
    element('participant-question').textContent = target
      ? `Освободить место «${name}»? Прежняя ссылка перестанет действовать. Для возвращения понадобится новая.`
      : 'Отозвать ссылку? Все, кто уже вошёл, сохранят доступ к комнате.'
    panel.hidden = false
    cancel.focus()
  }
  revoke.addEventListener('click', () => ask())
  cancel.addEventListener('click', reset)
  confirm.addEventListener('click', async () => {
    if (confirm.disabled || panel.hidden) return
    const target = selected
    cancel.disabled = confirm.disabled = true
    try {
      if (target) await post(`/api/rooms/${roomId}/release`, { role: target })
      else await post(`/api/rooms/${roomId}/invite`, { revoke: true })
      clearInvite()
      notice.textContent = target ? 'Место освобождено. Ссылка отозвана.' : 'Ссылка отозвана.'
    } catch (error) {
      notice.textContent = messageOf(error)
    } finally {
      selected = null
      panel.hidden = true
      notice.hidden = false
      cancel.disabled = confirm.disabled = false
    }
  })
  element('dismiss-participants').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', reset)

  return function render(view: PlayerView, presence?: Presence) {
    if (!dialog.open) return
    if (view.connection !== 'connected' || !presence) {
      dialog.close()
      return
    }
    const rows = presence.members.map((peer) => {
      const name = roomMemberName(roomId, peer.role, presence.guestEpoch, peer.nickname)
      const waiting = view.waitingFor === peer.role || view.waitingToStart?.includes(peer.role)
      const status = playbackLabel(peer, view)
      const labels = [peer.role === role && 'Вы', peer.role === 'host' && 'Ведущий',
        peer.role === view.controller && 'Управляет', waiting && 'Ждём', status]
      const summary = [peer.role === role && 'Вы', peer.role === 'host' && 'Ведущий',
        peer.role !== 'host' && peer.role === view.controller && 'Управляет',
        (!peer.online || peer.issue || waiting) && status]
      return { role: peer.role, allowed: Boolean(peer.videoAccess), name, online: peer.online,
        label: labels.filter(Boolean).join(' · '), summary: summary.filter(Boolean).join(' · ') }
    })
    const signature = JSON.stringify([view.media.title, presence.inviteActive, rows])
    if (signature === lastRows) return
    lastRows = signature
    element('participants-media').textContent = view.media.title
    revoke.hidden = role !== 'host' || !presence.inviteActive
    if (selected && !rows.some((row) => row.role === selected && !row.online)) reset()
    list.replaceChildren(...rows.map((row) => {
      const item = document.createElement('li')
      const name = document.createElement('strong')
      name.textContent = row.name
      const info = document.createElement('span')
      info.textContent = row.label
      info.className = 'participant-details'
      const summary = document.createElement('span')
      summary.className = 'participant-summary'
      summary.textContent = row.summary
      name.title = row.label
      item.append(name, info, summary)
      if (role === 'host' && row.role === 'host') {
        const fixed = document.createElement('span')
        fixed.className = 'access-fixed'
        fixed.textContent = 'Всегда'
        item.append(fixed)
      }
      if (role === 'host' && row.role !== 'host') {
        const access = document.createElement('input')
        access.type = 'checkbox'
        access.className = 'video-access'
        access.checked = row.allowed
        access.title = 'Разрешить менять видео по ссылке и добавлять в очередь'
        access.setAttribute('aria-label', row.name + ' может включать видео')
        access.addEventListener('change', async () => {
          access.disabled = true
          notice.hidden = true
          try {
            await post(`/api/rooms/${roomId}/video-access`, { role: row.role, allowed: access.checked })
          } catch (error) {
            access.checked = row.allowed
        access.title = 'Разрешить менять видео по ссылке и добавлять в очередь'
            notice.textContent = messageOf(error)
            notice.hidden = false
          } finally { access.disabled = false }
        })
        item.append(access)
      }
      if (role === 'host' && row.role !== 'host' && !row.online) {
        const release = document.createElement('button')
        release.className = 'text-button'
        release.textContent = 'Освободить место'
        release.addEventListener('click', () => ask(row.role, row.name))
        item.append(release)
      }
      return item
    }))
  }
}
