export function mediaToolbarMarkup(host: boolean) {
  const linkLabel = host ? 'Ссылка на видео' : 'Предложить видео'
  const openLabel = host ? 'Открыть видео' : 'Отправить ведущему'
  const linkForm = `<form id="media-form" class="media-link">
      <label for="media-url" class="sr-only">${linkLabel}</label>
      <input id="media-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="${host ? 'Вставьте ссылку или перетащите файл' : linkLabel}" autocomplete="off" required />
      <span id="media-provider" class="media-provider" hidden></span>
      <button id="media-queue-add" class="media-queue-add" type="button" aria-label="Добавить ссылку в очередь" title="Добавить ссылку в очередь" hidden><span aria-hidden="true">+</span> В очередь</button>
      <button id="media-submit" class="media-submit" type="submit" aria-label="${openLabel}" title="${openLabel}"><span class="media-arrow" aria-hidden="true"></span></button>
    </form>
    ${host ? `<div id="file-choice" class="file-choice" hidden>
      <div><strong id="file-name"></strong><button type="button" class="dialog-close" id="discard-file" aria-label="Отменить выбор файла">×</button></div>
      <div><button type="button" class="button primary" id="file-open">Открыть сейчас</button>
      <button type="button" class="button secondary" id="file-queue">В очередь</button></div>
    </div>` : ''}
    <p class="link-status" id="media-link-feedback" role="status" hidden></p>`
  const actions = `
    <button id="queue-toggle" class="queue-toggle" type="button" aria-label="Очередь видео" title="Очередь видео" aria-expanded="false" aria-controls="room-queue"><span class="queue-icon" aria-hidden="true"></span>Очередь<span id="queue-count" class="queue-count" aria-hidden="true" hidden></span></button>
    <section id="room-queue" class="video-queue" aria-label="Очередь" hidden>
        ${host ? '<button id="queue-skip" class="button secondary queue-skip" type="button" aria-label="Пропустить текущее видео" title="Включить следующее видео" disabled>Пропустить <span aria-hidden="true">⏭</span></button>' : ''}
        ${host ? '<div id="source-suggestion" class="source-suggestion" hidden><div><strong>Гость предложил видео</strong><span id="suggestion-title"></span></div><div class="suggestion-actions"><button id="open-suggestion" class="button secondary" type="button">Открыть</button><button id="queue-suggestion" class="button secondary" type="button">В очередь</button><button id="dismiss-suggestion" class="text-button" type="button">Отклонить</button></div></div>' : ''}
        <p id="queue-empty" class="queue-empty">Очередь пуста</p>
        <ol id="queue-items" class="queue-items" aria-label="Видео в очереди"></ol>
    </section>`
  return `<div id="media-toolbar" class="media-toolbar">
    <button id="choose-video" class="media-icon-button video-toggle" type="button" title="Открыть видео или очередь" aria-controls="video-panel" aria-expanded="false">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M12 2v20M2 12h20"/></svg>
      <span class="video-toggle-label">Видео</span>
    </button>
    <section class="video-panel" id="video-panel" aria-label="Видео и очередь" hidden inert>
      <div class="video-panel-heading">
        <strong>Видео</strong>
        <button type="button" class="dialog-close" id="close-video-panel" aria-label="Закрыть меню видео" title="Закрыть меню видео">×</button>
      </div>
      ${linkForm}${actions}
    </section>
    <div id="media-notice" class="media-popover media-notice" hidden>
      <p id="media-feedback" role="status"></p>
      ${host ? '<progress id="upload-progress" max="100" value="0" aria-label="Загрузка файла" hidden></progress><button id="cancel-upload" class="text-button" type="button" hidden>Отменить загрузку</button>' : ''}
    </div>
  </div>`
}
