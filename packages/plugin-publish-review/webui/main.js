import { connect } from '/frames/_base/frame.js';

const frame = await connect();
for (const node of document.querySelectorAll('[data-t]')) node.textContent = frame.t(node.dataset.t);
const $ = id => document.getElementById(id);
const MAX_FILES = 200,
  MAX_BYTES = 25 * 1024 * 1024,
  CHUNK = 384 * 1024;
let choices = [],
  selected = [],
  current = null,
  uploadId = null,
  busy = false,
  inspection = 0,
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
  $('publish').disabled = value || !selected.length || !current;
  $('cancel').disabled = !value || cancelled;
}
function name() {
  return $('name').value.trim();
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
  await inspect();
}
async function inspect() {
  const request = ++inspection;
  current = null;
  const target = destination(),
    workName = name();
  if (target && /^[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?$/.test(workName)) {
    const result = await frame.data('current', { destination: target.id, name: workName });
    if (request !== inspection || target.id !== $('destination').value || workName !== name()) return;
    current = result;
    $('mode').textContent =
      result.work?.state === 'cleanup-pending'
        ? frame.t('modeCleanupPending')
        : result.work
          ? frame.t('modeUpdate', { version: result.work.version, url: result.work.url })
          : frame.t('modeCreate');
    if (result.work?.state === 'cleanup-pending') current = null;
  } else $('mode').textContent = frame.t('modeIncomplete');
  disable(busy);
}
function inspectFiles() {
  const all = [...$('folder').files];
  const root = all[0]?.webkitRelativePath.split('/')[0];
  selected = all
    .map(file => ({ file, path: file.webkitRelativePath.slice(root.length + 1) }))
    .filter(item => item.path && !item.path.split('/').some(part => part.startsWith('.')));
  const total = selected.reduce((sum, item) => sum + item.file.size, 0);
  const allowed = /\.(?:html?|css|m?js|png|jpe?g|gif|webp|avif|svg|ico)$/i;
  const invalid = selected.filter(
    item =>
      !allowed.test(item.path) ||
      !item.path.split('/').every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..') ||
      item.path === '_worker.js',
  );
  const names = selected.map(item => item.path);
  const problem = invalid.length
    ? frame.t('unsupportedFiles', { files: invalid.map(item => item.path) })
    : names.length !== new Set(names).size
      ? frame.t('duplicateFiles')
      : !names.includes('index.html')
        ? frame.t('missingIndex')
        : selected.length > MAX_FILES
          ? frame.t('tooManyFiles', { max: MAX_FILES })
          : total > MAX_BYTES
            ? frame.t('tooLarge', { max: MAX_BYTES / 1024 / 1024 })
            : '';
  $('summary').textContent = frame.t('summary', {
    count: selected.length,
    size: (total / 1024 / 1024).toFixed(2),
    problem,
  });
  $('files').replaceChildren(
    ...selected.map(item => {
      const li = document.createElement('li');
      li.textContent = `${item.path} · ${item.file.size} B`;
      return li;
    }),
  );
  if (problem) selected = [];
  disable(busy);
}
function base64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function cancel() {
  if (!busy || cancelled) return;
  cancelled = true;
  $('cancel').disabled = true;
  status(frame.t('cancelling'));
}
async function publish() {
  if (busy || !current || !selected.length) return;
  const target = destination(),
    workName = name();
  const files = selected;
  const seen = current;
  cancelled = false;
  disable(true);
  try {
    const fresh = await frame.data('current', { destination: target.id, name: workName });
    if (cancelled) throw new Error(frame.t('cancelled'));
    if (fresh.work?.state === 'cleanup-pending') throw new Error(frame.t('cleanupFirst'));
    if (fresh.identity !== seen.identity || (fresh.work?.version ?? null) !== (seen.work?.version ?? null))
      throw new Error(frame.t('targetChanged'));
    uploadId = await frame.action('begin', {
      destination: target.id,
      identity: fresh.identity,
      name: workName,
      version: fresh.work?.version ?? '',
    });
    if (!uploadId) throw new Error(frame.t('beginFailed'));
    const id = uploadId;
    let done = 0;
    for (const { file, path } of files) {
      if (cancelled) throw new Error(frame.t('cancelled'));
      if (file.size === 0) await frame.action('empty', { uploadId: id, path });
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        if (cancelled) throw new Error(frame.t('cancelled'));
        const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
        await frame.action('append', { uploadId: id, path, offset, data: base64(bytes) });
      }
      done++;
      status(frame.t('sent', { done, total: files.length }));
    }
    if (cancelled) throw new Error(frame.t('cancelled'));
    $('cancel').disabled = true;
    const result = await frame.action('publish', {
      uploadId: id,
      destination: target.id,
      identity: fresh.identity,
      name: workName,
      version: fresh.work?.version ?? '',
    });
    uploadId = null;
    status(result || frame.t('publishDone'));
    await inspect();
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
$('destination').addEventListener('change', () => inspect().catch(errorOf));
$('name').addEventListener('change', () => inspect().catch(errorOf));
$('folder').addEventListener('change', inspectFiles);
$('publish').addEventListener('click', publish);
$('cancel').addEventListener('click', () => cancel().catch(errorOf));
frame.onInvalidate(() => refresh().catch(errorOf));
refresh().catch(errorOf);
