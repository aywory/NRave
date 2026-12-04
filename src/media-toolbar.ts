import { UPLOAD_LIMIT_MIB } from '../shared/uploads.js'
import { platformPickerMarkup } from './platform-panel.js'

export function mediaToolbarMarkup(host: boolean) {
  const linkLabel = host ? 'Ссылка на видео' : 'Предложить видео'
  const openLabel = host ? 'Открыть видео' : 'Отправить ведущему'
  const linkForm = `<form id="media-form" class="media-link">
      <label for="media-url" class="sr-only">${linkLabel}</label>
      <input id="media-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="${host ? 'Вставить ссылку на видео' : linkLabel}" autocomplete="off" required />
      <span id="media-provider" class="media-provider" hidden></span>
      ${host ? '<button id="media-queue-add" class="media-queue-add" type="button" aria-label="Добавить ссылку в очередь" title="Добавить ссылку в очередь" hidden><span aria-hidden="true">+</span> В очередь</button>' : ''}
      <button id="media-submit" class="media-submit" type="submit" aria-label="${openLabel}" title="${openLabel}"><span class="media-arrow" aria-hidden="true"></span></button>
    </form>
    <p class="platform-status" id="media-link-feedback" role="status" hidden></p>`
  const actions = `<div class="platform-actions">
      ${host ? `<input id="media-file" type="file" accept="video/mp4,video/webm,.mp4,.webm" aria-label="Файл с компьютера" hidden />
        <button id="choose-file" class="platform-action" type="button" title="MP4 или WebM до ${UPLOAD_LIMIT_MIB} МиБ"><span class="upload-icon" aria-hidden="true"></span>Файл с ПК</button>` : ''}
      <button id="queue-toggle" class="platform-action" type="button" aria-label="Очередь видео" title="Очередь видео" aria-expanded="false" aria-controls="room-queue"><span class="queue-icon" aria-hidden="true"></span>Очередь<span id="queue-count" class="queue-count" aria-hidden="true" hidden></span></button>
    </div>
    <section id="room-queue" class="video-queue" aria-label="Очередь" hidden>
        ${host ? '<button id="queue-skip" class="button secondary queue-skip" type="button" aria-label="Пропустить текущее видео" title="Включить следующее видео" disabled>Пропустить <span aria-hidden="true">⏭</span></button>' : ''}
        ${host ? '<div id="source-suggestion" class="source-suggestion" hidden><div><strong>Гость предложил видео</strong><span id="suggestion-title"></span></div><div class="suggestion-actions"><button id="open-suggestion" class="button secondary" type="button">Открыть</button><button id="queue-suggestion" class="button secondary" type="button">В очередь</button><button id="dismiss-suggestion" class="text-button" type="button">Отклонить</button></div></div>' : ''}
        <p id="queue-empty" class="queue-empty">Очередь пуста</p>
        <ol id="queue-items" class="queue-items" aria-label="Видео в очереди"></ol>
    </section>`
  return `<div id="media-toolbar" class="media-toolbar">
    ${platformPickerMarkup(`${linkForm}${actions}`)}
    <div id="media-notice" class="media-popover media-notice" hidden>
      <p id="media-feedback" role="status"></p>
      ${host ? '<progress id="upload-progress" max="100" value="0" aria-label="Загрузка файла" hidden></progress><button id="cancel-upload" class="text-button" type="button" hidden>Отменить загрузку</button>' : ''}
    </div>
  </div>`
}
