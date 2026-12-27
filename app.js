import { findProvenance, stripImage } from './strip-image.js';
import { stripVideo } from './strip-video.js';

const $ = (id) => document.getElementById(id);
const list = $('list');
const empty = $('empty');
const picker = $('picker');
const pickLabel = picker.closest('label');
const clearButton = $('clear');
const bar = $('bar');
const saveAllButton = $('save-all');

/** @type {{id: number, name: string, isVideo: boolean, status: 'working'|'done'|'failed', removed: string[], note?: string, error?: string, blob?: Blob, outName?: string, saved: boolean}[]} */
let items = [];
let nextId = 1;
let busy = false;

const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'qt', '3gp']);
const extension = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const baseName = (name) => name.replace(/\.[^.]*$/, '') || 'file';
const isVideoFile = (file) => file.type.startsWith('video/') || VIDEO_EXTENSIONS.has(extension(file.name));

// MARK: Cleaning

async function reencode(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
    if (!blob) throw new Error('empty');
    return blob;
  } catch {
    throw new Error('Браузер не може відкрити цей формат зображення');
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function cleanImage(file, item) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const found = findProvenance(bytes);
  const result = stripImage(bytes);

  if (result) {
    const left = findProvenance(result.data);
    // The container parser already reports C2PA; do not list it twice.
    const extra = found.filter((label) => !(label.startsWith('C2PA') && result.removed.some((r) => r.startsWith('C2PA'))));
    item.removed = [...extra, ...result.removed];
    item.blob = new Blob([result.data], { type: result.mime });
    item.outName = `${baseName(file.name)}-clean.${result.ext}`;
    if (left.length) item.note = `Після очищення лишилося: ${left.join(', ')}`;
    return;
  }

  const blob = await reencode(file);
  const left = findProvenance(new Uint8Array(await blob.arrayBuffer()));
  item.removed = [...found, 'Усі метадані'];
  item.blob = blob;
  item.outName = `${baseName(file.name)}-clean.jpg`;
  item.note = left.length
    ? `Після очищення лишилося: ${left.join(', ')}`
    : 'Формат перезаписано як JPEG з якістю 95%';
}

async function cleanVideo(file, item) {
  const result = await stripVideo(file);
  item.removed = result.removed;
  item.blob = result.blob;
  item.outName = `${baseName(file.name)}-clean.${result.ext}`;
}

async function add(files) {
  if (!files.length || busy) return;
  busy = true;
  const batch = files.map((file) => {
    const item = { id: nextId++, name: file.name || 'Файл', isVideo: isVideoFile(file), status: 'working', removed: [], saved: false };
    items.push(item);
    return [file, item];
  });
  render();

  for (const [file, item] of batch) {
    try {
      if (item.isVideo) await cleanVideo(file, item);
      else await cleanImage(file, item);
      item.status = 'done';
    } catch (error) {
      item.status = 'failed';
      item.error = error && error.message ? error.message : 'Не вдалося обробити файл';
    }
    render();
  }
  busy = false;
  render();
}

// MARK: Saving

const touchDevice = window.matchMedia('(pointer: coarse)').matches;

function toFile(item) {
  return new File([item.blob], item.outName, { type: item.blob.type });
}

function download(item) {
  const url = URL.createObjectURL(item.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = item.outName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function save(targets) {
  if (!targets.length) return;
  const files = targets.map(toFile);
  if (touchDevice && navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
    } catch (error) {
      if (error && error.name === 'AbortError') return; // the share sheet was closed
      targets.forEach(download);
    }
  } else {
    targets.forEach(download);
  }
  for (const item of targets) item.saved = true;
  render();
}

// MARK: Screen

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderItem(item) {
  const row = element('li', 'item');
  const name = element('div', 'name', item.name);
  name.append(' ', element('span', 'kind', item.isVideo ? 'відео' : 'фото'));
  row.append(name);

  const side = element('div', 'side');
  if (item.status === 'working') {
    row.append(element('div', 'detail', 'Обробка…'));
    const spinner = element('div', 'spinner');
    spinner.setAttribute('role', 'status');
    spinner.setAttribute('aria-label', 'Обробка');
    side.append(spinner);
  } else if (item.status === 'failed') {
    row.append(element('div', 'error', item.error));
  } else {
    row.append(element('div', 'detail', item.removed.length
      ? `Прибрано: ${item.removed.join(', ')}`
      : 'Службових даних не знайдено'));
    if (item.note) row.append(element('div', 'note', item.note));
    if (item.saved) {
      side.append(element('span', 'done', 'Збережено'));
    } else {
      const button = element('button', 'small', 'Зберегти');
      button.type = 'button';
      button.addEventListener('click', () => save([item]));
      side.append(button);
    }
  }
  row.append(side);
  return row;
}

function render() {
  list.replaceChildren(...items.map(renderItem));
  list.hidden = items.length === 0;
  empty.hidden = items.length > 0;
  clearButton.hidden = items.length === 0;
  clearButton.disabled = busy;
  picker.disabled = busy;
  pickLabel.classList.toggle('busy', busy);

  const unsaved = items.filter((item) => item.status === 'done' && !item.saved);
  bar.hidden = unsaved.length < 2;
  saveAllButton.textContent = `Зберегти всі (${unsaved.length})`;
  saveAllButton.disabled = busy;
}

picker.addEventListener('change', () => {
  const files = [...picker.files];
  picker.value = '';
  add(files);
});

clearButton.addEventListener('click', () => {
  items = [];
  render();
});

saveAllButton.addEventListener('click', () => {
  save(items.filter((item) => item.status === 'done' && !item.saved));
});

// Dropping files onto the page works on a computer.
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => {
  event.preventDefault();
  if (event.dataTransfer) add([...event.dataTransfer.files]);
});

render();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
