import { connect } from '/frames/_base/frame.js';

const frame = await connect();
for (const node of document.querySelectorAll('[data-t]')) node.textContent = frame.t(node.dataset.t);
const $ = id => document.getElementById(id);
const CHUNK = 384 * 1024;
let choices = [],
  selected = [],
  // 选好的文件服务端核过、都收
  accepted = false,
  current = null,
  uploadId = null,
  busy = false,
  inspection = 0,
  checking = 0,
  cancelled = false;
function status(value) {
  $('status').textContent = value;
}
function errorOf(error) {
  if (error?.code !== 'cancelled') status(error?.message ?? String(error));
}
function disable(value) {
  busy = value;
  for (const id of ['destination', 'name', 'folder']) $(id).disabled = value;
  $('upload').disabled = value || !accepted || !current;
  $('cancel').disabled = !value || cancelled;
}
function name() {
  return $('name').value;
}
function destination() {
  return choices.find(item => item.id === $('destination').value);
}
async function refresh() {
  if (busy) return;
  const old = $('destination').value;
  choices = await frame.data('destinations');
  $('destination').replaceChildren(
    ...choices.map(item => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = `${item.label} (${item.id})`;
      return option;
    }),
  );
  if (choices.some(item => item.id === old)) $('destination').value = old;
  await Promise.all([inspect(), checkFiles()]);
}
async function inspect() {
  const request = ++inspection;
  current = null;
  const target = destination(),
    workName = name();
  if (target && $('name').checkValidity()) {
    const result = await frame.data('current', { destination: target.id, name: workName });
    if (request !== inspection || target.id !== $('destination').value || workName !== name()) return;
    current = result;
    $('mode').textContent = result.work
      ? frame.t('modeUpdate', { version: result.work.version, url: result.work.url })
      : frame.t('modeCreate');
  } else $('mode').textContent = frame.t('modeIncomplete');
  disable(busy);
}
function sizes() {
  return Object.fromEntries(selected.map(({ file, path }) => [path, file.size]));
}
function selectFiles() {
  const all = [...$('folder').files];
  const root = all[0]?.webkitRelativePath.split('/')[0];
  selected = all
    .map(file => ({ file, path: file.webkitRelativePath.slice(root.length + 1) }))
    .filter(item => !item.path.split('/').some(part => part.startsWith('.')));
  const total = selected.reduce((sum, item) => sum + item.file.size, 0);
  $('summary').textContent = frame.t('draftSize', { count: selected.length, size: Math.ceil(total / 1024) });
  $('files').replaceChildren(
    ...selected.map(item => {
      const li = document.createElement('li');
      li.textContent = `${item.path}, ${item.file.size} B`;
      return li;
    }),
  );
  return checkFiles();
}
// 收哪些由服务端按选中的目的地判，换了文件夹或目的地都再问一次
async function checkFiles() {
  const request = ++checking;
  accepted = false;
  $('problems').textContent = '';
  disable(busy);
  const target = destination();
  if (!target || !selected.length) return;
  const problems = await frame.action('check', { destination: target.id, files: sizes() });
  if (request !== checking) return;
  $('problems').textContent = problems ?? '';
  accepted = !problems;
  disable(busy);
}
function base64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function cancel() {
  if (!busy || cancelled) return;
  cancelled = true;
  $('cancel').disabled = true;
  status(frame.t('cancelling'));
}
async function upload() {
  cancelled = false;
  disable(true);
  try {
    const id = await frame.action('begin', { destination: destination().id, name: name(), files: sizes() });
    uploadId = id;
    let done = 0;
    for (const { file, path } of selected) {
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        if (cancelled) throw new Error(frame.t('cancelled'));
        const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
        await frame.action('append', { uploadId: id, path, offset, data: base64(bytes) });
      }
      done++;
      status(frame.t('sent', { done, total: selected.length }));
    }
    if (cancelled) throw new Error(frame.t('cancelled'));
    $('cancel').disabled = true;
    status(await frame.action('finish', { uploadId: id }));
    uploadId = null;
  } catch (error) {
    if (uploadId) {
      const id = uploadId;
      uploadId = null;
      await frame.action('cancelUpload', { uploadId: id }).catch(() => {});
    }
    errorOf(error);
  } finally {
    cancelled = false;
    disable(false);
  }
}
$('destination').addEventListener('change', () => Promise.all([inspect(), checkFiles()]).catch(errorOf));
$('name').addEventListener('change', () => {
  $('name').value = name().trim();
  inspect().catch(errorOf);
});
$('folder').addEventListener('change', () => selectFiles().catch(errorOf));
$('upload').addEventListener('click', upload);
$('cancel').addEventListener('click', cancel);
frame.onInvalidate(() => refresh().catch(errorOf));
refresh().catch(errorOf);
