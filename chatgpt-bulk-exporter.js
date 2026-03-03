// ==UserScript==
// @name         ChatGPT Bulk Exporter
// @namespace    chatgpt-bulk-exporter
// @version      1.0.0
// @description  Bulk export ChatGPT conversations (HTML, JSON, Markdown) with attachments and folder structure. Supports projects, pause/resume, time range filtering.
// @author       Vitalii Rizo
// @license      MIT
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdn.jsdelivr.net/npm/marked@17.0.1/lib/marked.umd.min.js
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
'use strict';

/* ═══════════════════════════════════════════════════════════════
   Config
   ═══════════════════════════════════════════════════════════════ */

const CFG = {
  PAGE_SIZE: 100,
  MAX_RETRIES: 3,
  STORAGE_KEY: 'cbe_progress',
  MAX_NAME_LEN: 80,
};

/* ═══════════════════════════════════════════════════════════════
   State
   ═══════════════════════════════════════════════════════════════ */

const S = {
  token: null,
  phase: 'idle',
  conversations: [],
  availableProjects: [],
  projectsLoaded: false,
  scanProjectId: null,
  scanProjectName: null,
  scanDateFrom: null,
  scanDateTo: null,
  selected: new Set(),
  flatOrder: [],
  lastClickIdx: -1,

  zipFiles: null,
  usedPaths: new Set(),
  exportIdx: 0,
  exportPaused: false,
  exportAborted: false,
  exportedCount: 0,
  exportErrors: [],
  exportStartTime: 0,
};

/* ═══════════════════════════════════════════════════════════════
   Utilities
   ═══════════════════════════════════════════════════════════════ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DELAYS = {
  LIST_PAGE:  { min: 500,  max: 1200 },
  CONV_DETAIL: { min: 600, max: 1500 },
  ATTACHMENT: { min: 200,  max: 500 },
};

let backoffMultiplier = 1;
let successStreak = 0;

function smartDelay(kind) {
  const d = DELAYS[kind] || DELAYS.CONV_DETAIL;
  const base = d.min + Math.random() * (d.max - d.min);
  return sleep(Math.round(base * backoffMultiplier));
}

function onRateLimited() {
  backoffMultiplier = Math.min(backoffMultiplier * 2, 8);
  successStreak = 0;
  console.log(`[CBE] Rate limited — backoff multiplier now ${backoffMultiplier}x`);
}

function onRequestOk() {
  successStreak++;
  if (successStreak >= 10 && backoffMultiplier > 1) {
    backoffMultiplier = Math.max(backoffMultiplier * 0.7, 1);
    successStreak = 0;
    console.log(`[CBE] Steady success — backoff reduced to ${backoffMultiplier.toFixed(1)}x`);
  }
}

function safeName(name) {
  return (name || 'Untitled')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, CFG.MAX_NAME_LEN) || 'Untitled';
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts > 1e12 ? ts : ts * 1000) : new Date(ts);
  return isNaN(d) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function toISO(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts > 1e12 ? ts : ts * 1000) : new Date(ts);
  return isNaN(d) ? '' : d.toISOString();
}

function tsToMs(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts > 1e12 ? ts : ts * 1000;
  return new Date(ts).getTime() || 0;
}

function uniquePath(base) {
  if (!S.usedPaths.has(base)) { S.usedPaths.add(base); return base; }
  let n = 2;
  while (S.usedPaths.has(`${base} (${n})`)) n++;
  const p = `${base} (${n})`;
  S.usedPaths.add(p);
  return p;
}

function esc(str) {
  return (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c;
  }
  return tbl;
})();

function crc32(data) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) crc = CRC32_TABLE[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(files) {
  const enc = new TextEncoder();
  const entries = files.map((f) => ({
    name: enc.encode(f.name),
    data: typeof f.data === 'string' ? enc.encode(f.data) : f.data,
  }));

  let offset = 0;
  const offsets = [];
  for (const e of entries) { offsets.push(offset); offset += 30 + e.name.length + e.data.length; }
  const centralDirOffset = offset;
  for (const e of entries) { offset += 46 + e.name.length; }
  const centralDirSize = offset - centralDirOffset;
  offset += 22;

  const buf = new ArrayBuffer(offset);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let pos = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const crc = crc32(e.data);
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 8, 0, true);
    view.setUint32(pos + 14, crc, true);
    view.setUint32(pos + 18, e.data.length, true);
    view.setUint32(pos + 22, e.data.length, true);
    view.setUint16(pos + 26, e.name.length, true);
    pos += 30;
    bytes.set(e.name, pos); pos += e.name.length;
    bytes.set(e.data, pos); pos += e.data.length;
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const crc = crc32(e.data);
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint32(pos + 16, crc, true);
    view.setUint32(pos + 20, e.data.length, true);
    view.setUint32(pos + 24, e.data.length, true);
    view.setUint16(pos + 28, e.name.length, true);
    view.setUint32(pos + 42, offsets[i], true);
    pos += 46;
    bytes.set(e.name, pos); pos += e.name.length;
  }

  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 8, entries.length, true);
  view.setUint16(pos + 10, entries.length, true);
  view.setUint32(pos + 12, centralDirSize, true);
  view.setUint32(pos + 16, centralDirOffset, true);

  return new Blob([buf], { type: 'application/zip' });
}

/* ═══════════════════════════════════════════════════════════════
   API Layer
   ═══════════════════════════════════════════════════════════════ */

async function getToken() {
  if (S.token) return S.token;
  const r = await fetch('/api/auth/session');
  if (!r.ok) throw new Error('Auth failed');
  S.token = (await r.json()).accessToken;
  return S.token;
}

async function api(path, opts = {}, retries = CFG.MAX_RETRIES) {
  const token = await getToken();
  const r = await fetch(path, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, ...opts.headers },
  });

  if (r.status === 401 && retries > 0) {
    S.token = null;
    await sleep(1000);
    return api(path, opts, retries - 1);
  }
  if (r.status === 429 && retries > 0) {
    onRateLimited();
    const wait = parseInt(r.headers.get('retry-after') || '10', 10);
    await sleep(wait * 1000);
    return api(path, opts, retries - 1);
  }
  if (r.ok) onRequestOk();
  return r;
}

async function fetchConvPage(offset = 0) {
  const r = await api(`/backend-api/conversations?offset=${offset}&limit=${CFG.PAGE_SIZE}&order=updated`);
  if (!r.ok) throw new Error(`List failed: ${r.status}`);
  return r.json();
}

async function fetchAllConversations(dateFrom, dateTo, onProgress) {
  const all = [];
  let offset = 0;
  let total = Infinity;
  let shouldStop = false;

  while (offset < total && !shouldStop) {
    const data = await fetchConvPage(offset);
    total = data.total || 0;
    const items = data.items || [];
    if (!items.length) break;

    for (const c of items) {
      const updateMs = tsToMs(c.update_time);
      if (dateFrom && updateMs < dateFrom) { shouldStop = true; break; }
      if (!dateTo || updateMs <= dateTo) all.push(c);
    }

    offset += items.length;
    if (onProgress) onProgress(all.length, shouldStop ? all.length : total);
    if (!shouldStop && offset < total) await smartDelay('LIST_PAGE');
  }
  return all;
}

async function fetchProjectConvs(gizmoId, dateFrom, dateTo, onProgress) {
  const all = [];
  let cursor = '0';
  let shouldStop = false;

  while (!shouldStop) {
    const r = await api(`/backend-api/gizmos/${gizmoId}/conversations?cursor=${encodeURIComponent(cursor)}`);
    if (!r.ok) throw new Error(`Project conversations failed: ${r.status}`);
    const data = await r.json();
    const items = data.items || [];
    if (!items.length) break;

    for (const c of items) {
      const updateMs = tsToMs(c.update_time);
      if (dateFrom && updateMs < dateFrom) { shouldStop = true; break; }
      if (!dateTo || updateMs <= dateTo) all.push(c);
    }

    if (onProgress) onProgress(all.length);
    if (!data.cursor || shouldStop) break;
    cursor = data.cursor;
    await smartDelay('LIST_PAGE');
  }
  return all;
}

async function fetchConvDetail(id) {
  const r = await api(`/backend-api/conversation/${id}`);
  if (!r.ok) throw new Error(`Detail failed: ${r.status}`);
  return r.json();
}

function fetchWithTimeout(url, opts = {}, ms = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...opts, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

async function fetchFile(fileId) {
  try {
    const r = await fetchWithTimeout(`/backend-api/files/${fileId}/download`, {
      headers: { Authorization: `Bearer ${await getToken()}` },
    }, 30000);
    if (!r.ok) return null;
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('json')) {
      const d = await r.json();
      if (d.download_url) {
        const fr = await fetchWithTimeout(d.download_url, {}, 60000);
        return fr.ok ? fr.blob() : null;
      }
      return null;
    }
    return r.blob();
  } catch (err) {
    if (err.name === 'AbortError') console.warn(`[CBE] File download timed out: ${fileId}`);
    return null;
  }
}

/* ═══════════════════════════════════════════════════════════════
   Data Processing
   ═══════════════════════════════════════════════════════════════ */

function extractMessages(data) {
  if (!data.mapping || !data.current_node) return [];
  const msgs = [];
  let nid = data.current_node;

  while (nid) {
    const node = data.mapping[nid];
    if (!node) break;
    const m = node.message;

    if (m?.content && m.author) {
      if (m.author.role !== 'system') {
        const parts = m.content.parts || [];
        const texts = [];
        const atts = [];

        for (const p of parts) {
          if (typeof p === 'string') {
            texts.push(p);
          } else if (p?.content_type === 'image_asset_pointer') {
            const ptr = (p.asset_pointer || '').replace('file-service://', '');
            if (ptr) atts.push({ id: ptr, name: `image_${ptr.slice(-8)}.png`, type: 'image' });
          }
        }

        const metaAtts = m.metadata?.attachments || [];
        for (const a of metaAtts) {
          if (a.id) atts.push({ id: a.id, name: a.name || `file_${a.id.slice(-8)}`, type: a.mime_type || 'file' });
        }

        const text = texts.join('\n');
        if (text.trim() || atts.length) {
          msgs.push({
            role: m.author.role,
            content: text,
            ts: m.create_time,
            model: m.metadata?.model_slug || null,
            attachments: atts,
          });
        }
      }
    }
    nid = node.parent;
  }
  return msgs.reverse();
}

function collectAttachments(msgs) {
  const seen = new Set();
  const out = [];
  for (const m of msgs) {
    for (const a of m.attachments || []) {
      if (!seen.has(a.id)) { seen.add(a.id); out.push(a); }
    }
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════
   Export Generators
   ═══════════════════════════════════════════════════════════════ */

function genMarkdown(title, msgs, meta) {
  let md = `# ${title}\n\n`;
  if (meta.createTime) md += `> Created: ${fmtDate(meta.createTime)} | Exported from ChatGPT\n\n---\n\n`;

  for (const m of msgs) {
    const label = m.role === 'user' ? '## You' : '## ChatGPT';
    const model = m.model ? ` *(${m.model})*` : '';
    const time = m.ts ? ` — ${fmtDate(m.ts)}` : '';
    md += `${label}${model}${time}\n\n${m.content}\n\n`;

    if (m.attachments?.length) {
      md += '*Attachments:*\n';
      for (const a of m.attachments) md += `- [${a.name}](attachments/${safeName(a.name)})\n`;
      md += '\n';
    }
    md += '---\n\n';
  }
  return md;
}

function genJSON(title, msgs, meta) {
  return JSON.stringify({
    title,
    id: meta.id,
    create_time: toISO(meta.createTime),
    update_time: toISO(meta.updateTime),
    model: meta.model || null,
    project: meta.project || null,
    message_count: msgs.length,
    messages: msgs.map((m) => ({
      role: m.role,
      content: m.content,
      timestamp: toISO(m.ts),
      ...(m.model && { model: m.model }),
      ...(m.attachments?.length && {
        attachments: m.attachments.map((a) => ({ name: a.name, type: a.type })),
      }),
    })),
  }, null, 2);
}

function genHTML(title, msgs, meta) {
  let body = '';
  for (const m of msgs) {
    const rl = m.role === 'user' ? 'You' : 'ChatGPT';
    const rc = m.role === 'user' ? 'user' : 'assistant';
    const model = m.model ? `<span class="model">${esc(m.model)}</span>` : '';
    const time = m.ts ? `<span class="time">${esc(fmtDate(m.ts))}</span>` : '';

    let html;
    try { html = window.marked ? window.marked.parse(m.content || '') : esc(m.content || ''); }
    catch { html = esc(m.content || ''); }

    let atHTML = '';
    if (m.attachments?.length) {
      atHTML = '<div class="atts">';
      for (const a of m.attachments) {
        const sn = safeName(a.name);
        if (a.type === 'image' || (typeof a.type === 'string' && a.type.startsWith('image/'))) {
          atHTML += `<div class="att"><img src="attachments/${sn}" alt="${esc(a.name)}"/><span>${esc(a.name)}</span></div>`;
        } else {
          atHTML += `<div class="att"><a href="attachments/${sn}">${esc(a.name)}</a></div>`;
        }
      }
      atHTML += '</div>';
    }

    body += `<div class="msg ${rc}"><div class="mh"><strong>${rl}</strong>${model}${time}</div><div class="mb">${html}</div>${atHTML}</div>`;
  }

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#171717;color:#e0e0e0;line-height:1.6}
.wrap{max-width:800px;margin:0 auto;padding:2rem 1.5rem}
h1{font-size:1.5rem;margin-bottom:.25rem}
.meta{color:#888;font-size:.85rem;margin-bottom:2rem;padding-bottom:1rem;border-bottom:1px solid #333}
.msg{margin-bottom:1.5rem;padding:1rem;border-radius:8px}
.msg.user{background:#1a2a1a}.msg.assistant{background:#1e1e2e}
.mh{display:flex;gap:.5rem;align-items:center;margin-bottom:.5rem;font-size:.85rem}
.mh strong{font-size:.95rem}
.model{color:#888;font-size:.75rem;background:#333;padding:1px 6px;border-radius:4px}
.time{color:#666;font-size:.75rem;margin-left:auto}
.mb{font-size:.95rem}.mb pre{background:#111;padding:.75rem;border-radius:6px;overflow-x:auto;margin:.5rem 0}
.mb code{background:#111;padding:1px 4px;border-radius:3px;font-size:.9em}
.mb pre code{background:none;padding:0}.mb p{margin:.5rem 0}
.mb ul,.mb ol{margin:.5rem 0 .5rem 1.5rem}
.atts{margin-top:.75rem;padding-top:.5rem;border-top:1px dashed #333}
.att{margin:.25rem 0}.att img{max-width:300px;border-radius:4px;display:block;margin:.25rem 0}
.att a{color:#6ea8fe}
</style></head><body><div class="wrap">
<h1>${esc(title)}</h1>
<div class="meta">Created: ${esc(fmtDate(meta.createTime))} | Exported from ChatGPT</div>
${body}
</div></body></html>`;
}

/* ═══════════════════════════════════════════════════════════════
   Export Pipeline
   ═══════════════════════════════════════════════════════════════ */

function selectedList() {
  return S.flatOrder.filter((c) => S.selected.has(c.id));
}

async function startExport() {
  const list = selectedList();
  if (!list.length) return;

  S.phase = 'exporting';
  S.exportAborted = false;
  S.exportPaused = false;
  S.exportIdx = 0;
  S.exportedCount = 0;
  S.exportErrors = [];
  S.zipFiles = [];
  S.usedPaths = new Set();
  S.exportStartTime = Date.now();
  renderBody();

  await runExportLoop(list);
}

async function resumeExport() {
  S.exportPaused = false;
  S.phase = 'exporting';
  renderBody();
  await runExportLoop(selectedList());
}

async function runExportLoop(list) {
  for (let i = S.exportIdx; i < list.length; i++) {
    if (S.exportAborted) break;
    while (S.exportPaused) {
      await sleep(500);
      if (S.exportAborted) break;
    }
    if (S.exportAborted) break;

    S.exportIdx = i;
    updateProgress(i, list.length, list[i].title || 'Untitled');

    try {
      await exportOne(list[i]);
      S.exportedCount++;
    } catch (err) {
      console.error(`Export failed: "${list[i].title}"`, err);
      S.exportErrors.push({ title: list[i].title, error: err.message });
    }

    saveState();
    if (i < list.length - 1 && !S.exportAborted) await smartDelay('CONV_DETAIL');
  }

  if (!S.exportAborted) {
    S.zipFiles.push({ name: '_manifest.json', data: JSON.stringify({
      exported_at: new Date().toISOString(),
      total: S.exportedCount,
      errors: S.exportErrors,
    }, null, 2) });
    S.phase = 'done';
    S.exportIdx = 0;
    clearState();
    renderBody();
  }
}

function updateSubstep(detail, url) {
  const el = document.getElementById('cbe-prog-detail');
  const urlEl = document.getElementById('cbe-prog-url');
  if (el) el.textContent = detail || '';
  if (urlEl) urlEl.textContent = url ? `↳ ${url}` : '';
}

async function exportOne(conv) {
  const title = conv.title || 'Untitled';

  updateSubstep('Fetching conversation…', `/backend-api/conversation/${conv.id}`);
  const detail = await fetchConvDetail(conv.id);
  const msgs = extractMessages(detail);
  const atts = collectAttachments(msgs);

  updateSubstep(`Generating MD, JSON, HTML (${msgs.length} messages)…`);
  const proj = conv._projectName ? safeName(conv._projectName) : '_No Project';
  const name = safeName(title);
  const folder = uniquePath(`${proj}/${name}`);

  const meta = {
    id: conv.id,
    createTime: conv.create_time,
    updateTime: conv.update_time,
    model: detail.default_model_slug,
    project: conv._projectName || null,
  };

  S.zipFiles.push({ name: `${folder}/conversation.md`, data: genMarkdown(title, msgs, meta) });
  S.zipFiles.push({ name: `${folder}/conversation.json`, data: genJSON(title, msgs, meta) });
  S.zipFiles.push({ name: `${folder}/conversation.html`, data: genHTML(title, msgs, meta) });
  await sleep(0);

  for (let i = 0; i < atts.length; i++) {
    const att = atts[i];
    updateSubstep(
      `Downloading attachment ${i + 1}/${atts.length}: ${att.name}`,
      `/backend-api/files/${att.id}/download`,
    );
    try {
      const blob = await fetchFile(att.id);
      if (blob) {
        const buf = await blob.arrayBuffer();
        S.zipFiles.push({ name: `${folder}/attachments/${safeName(att.name)}`, data: new Uint8Array(buf) });
      }
    } catch (err) {
      console.warn(`Attachment failed: ${att.name}`, err);
    }
    await smartDelay('ATTACHMENT');
  }

  updateSubstep(`Done: "${title}"${atts.length ? ` (${atts.length} attachments)` : ''}`);
}

function downloadZip() {
  const btn = document.getElementById('cbe-download-btn');

  if (!S.zipFiles || !S.zipFiles.length) {
    console.warn('[CBE] No ZIP data to download');
    if (btn) btn.textContent = 'No data — re-export';
    return;
  }

  if (btn) { btn.disabled = true; btn.textContent = 'Building ZIP…'; }

  try {
    console.log(`[CBE] Building ZIP from ${S.zipFiles.length} files…`);
    const blob = buildZip(S.zipFiles);
    console.log('[CBE] ZIP built, size:', blob.size);

    const parts = ['ChatGPT'];
    if (S.scanProjectName) parts.push(safeName(S.scanProjectName));
    if (S.scanDateFrom && S.scanDateTo) parts.push(`${S.scanDateFrom}_to_${S.scanDateTo}`);
    else if (S.scanDateFrom) parts.push(`from_${S.scanDateFrom}`);
    else if (S.scanDateTo) parts.push(`to_${S.scanDateTo}`);
    parts.push(`${S.exportedCount}-chats`);
    const filename = `${parts.join('-')}.zip`;
    const url = URL.createObjectURL(blob);

    const a = Object.assign(document.createElement('a'), {
      href: url,
      download: filename,
      style: 'display:none',
    });
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      try { document.body.removeChild(a); } catch { /* already removed */ }
      URL.revokeObjectURL(url);
    }, 60000);

    if (btn) {
      btn.textContent = 'Downloaded ✓';
      setTimeout(() => { if (btn) { btn.textContent = 'Download ZIP'; btn.disabled = false; } }, 4000);
    }
  } catch (err) {
    console.error('[CBE] ZIP build/download failed:', err);
    if (btn) { btn.textContent = 'Failed — click to retry'; btn.disabled = false; }
  }
}

/* ═══════════════════════════════════════════════════════════════
   State Persistence
   ═══════════════════════════════════════════════════════════════ */

function saveState() {
  try {
    localStorage.setItem(CFG.STORAGE_KEY, JSON.stringify({
      ids: [...S.selected],
      idx: S.exportIdx,
      ts: Date.now(),
    }));
  } catch { /* ignore */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(CFG.STORAGE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (Date.now() - d.ts > 86400000) { clearState(); return null; }
    return d;
  } catch { return null; }
}

function clearState() {
  localStorage.removeItem(CFG.STORAGE_KEY);
}

/* ═══════════════════════════════════════════════════════════════
   Selection Logic
   ═══════════════════════════════════════════════════════════════ */

function toggleItem(id, idx, shiftKey) {
  if (shiftKey && S.lastClickIdx >= 0 && S.lastClickIdx !== idx) {
    const from = Math.min(S.lastClickIdx, idx);
    const to = Math.max(S.lastClickIdx, idx);
    const adding = !S.selected.has(id);
    for (let i = from; i <= to; i++) {
      const cid = S.flatOrder[i]?.id;
      if (cid) { if (adding) S.selected.add(cid); else S.selected.delete(cid); }
    }
  } else {
    if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
  }
  S.lastClickIdx = idx;
  refreshCheckboxes();
}

function selectAll() {
  for (const c of S.flatOrder) S.selected.add(c.id);
  S.lastClickIdx = -1;
  refreshCheckboxes();
}

function deselectAll() {
  S.selected.clear();
  S.lastClickIdx = -1;
  refreshCheckboxes();
}

function invertSelection() {
  for (const c of S.flatOrder) {
    if (S.selected.has(c.id)) S.selected.delete(c.id); else S.selected.add(c.id);
  }
  refreshCheckboxes();
}

function toggleProject(projName) {
  const items = S.flatOrder.filter((c) => (c._projectName || '_No Project') === projName);
  const allSelected = items.every((c) => S.selected.has(c.id));
  for (const c of items) {
    if (allSelected) S.selected.delete(c.id); else S.selected.add(c.id);
  }
  refreshCheckboxes();
}

function refreshCheckboxes() {
  const panel = document.getElementById('cbe-body');
  if (!panel) return;

  panel.querySelectorAll('.cbe-item-cb').forEach((cb) => {
    cb.checked = S.selected.has(cb.dataset.id);
  });

  panel.querySelectorAll('.cbe-group-cb').forEach((cb) => {
    const proj = cb.dataset.project;
    const items = S.flatOrder.filter((c) => (c._projectName || '_No Project') === proj);
    cb.checked = items.length > 0 && items.every((c) => S.selected.has(c.id));
    cb.indeterminate = !cb.checked && items.some((c) => S.selected.has(c.id));
  });

  const countEl = document.getElementById('cbe-sel-count');
  if (countEl) countEl.textContent = S.selected.size;

  const exportBtn = document.getElementById('cbe-export-btn');
  if (exportBtn) {
    exportBtn.disabled = S.selected.size === 0;
    exportBtn.textContent = `Export Selected (${S.selected.size})`;
  }
}

/* ═══════════════════════════════════════════════════════════════
   UI — Styles
   ═══════════════════════════════════════════════════════════════ */

function injectCSS() {
  const css = `
#cbe-trigger{position:fixed;bottom:20px;left:20px;z-index:99999;background:#10a37f;color:#fff;border:none;
  border-radius:12px;padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer;
  box-shadow:0 4px 12px rgba(0,0,0,.3);transition:all .2s;font-family:system-ui,sans-serif;display:flex;align-items:center;gap:8px}
#cbe-trigger:hover{background:#0d8c6d;transform:translateY(-1px)}
#cbe-trigger svg{width:18px;height:18px}

#cbe-overlay{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;
  font-family:system-ui,-apple-system,sans-serif}
.cbe-panel{background:#1e1e1e;border:1px solid #333;border-radius:16px;width:720px;max-height:85vh;
  display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.5)}
.cbe-hdr{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid #333}
.cbe-hdr h2{color:#e0e0e0;font-size:18px;margin:0}
.cbe-close{background:none;border:none;color:#888;font-size:24px;cursor:pointer;padding:4px 8px;border-radius:6px;line-height:1}
.cbe-close:hover{background:#333;color:#fff}
#cbe-body{padding:20px;overflow-y:auto;flex:1;color:#ccc;font-size:14px;line-height:1.5}

.cbe-section h3{color:#e0e0e0;font-size:15px;margin-bottom:12px}
.cbe-section p{margin-bottom:12px;color:#999}

.cbe-dates{display:flex;gap:12px;margin-bottom:16px;flex-wrap:wrap}
.cbe-dates label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#999}
.cbe-dates input,.cbe-dates select{background:#2a2a2a;border:1px solid #444;border-radius:8px;padding:8px 12px;color:#e0e0e0;font-size:13px}
.cbe-dates input:focus,.cbe-dates select:focus{outline:none;border-color:#10a37f}
.cbe-dates select{width:100%;cursor:pointer}
.cbe-dates select option{background:#2a2a2a;color:#e0e0e0}

.cbe-btn{background:#333;color:#e0e0e0;border:1px solid #444;border-radius:8px;padding:8px 16px;font-size:13px;
  cursor:pointer;transition:all .15s;font-weight:500}
.cbe-btn:hover{background:#444}
.cbe-btn:disabled{opacity:.4;cursor:not-allowed}
.cbe-btn--primary{background:#10a37f;color:#fff;border-color:#10a37f}
.cbe-btn--primary:hover{background:#0d8c6d}
.cbe-btn--primary:disabled{background:#555;border-color:#555}
.cbe-btn--danger{background:#c0392b;color:#fff;border-color:#c0392b}
.cbe-btn--danger:hover{background:#a93226}

.cbe-toolbar{display:flex;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.cbe-toolbar .cbe-info{margin-right:auto;color:#999;font-size:13px}
.cbe-toolbar .cbe-info strong{color:#e0e0e0}

.cbe-list{max-height:400px;overflow-y:auto;border:1px solid #333;border-radius:8px;margin-bottom:16px;background:#161616}

.cbe-group-hdr{display:flex;align-items:center;gap:8px;padding:8px 12px;background:#222;border-bottom:1px solid #333;
  cursor:pointer;user-select:none;position:sticky;top:0;z-index:1}
.cbe-group-hdr:hover{background:#2a2a2a}
.cbe-group-hdr .cbe-folder-icon{font-size:15px}
.cbe-group-hdr .cbe-group-name{font-weight:600;color:#e0e0e0;font-size:13px;flex:1}
.cbe-group-hdr .cbe-group-count{color:#888;font-size:12px}

.cbe-item{display:flex;align-items:center;gap:8px;padding:6px 12px 6px 32px;border-bottom:1px solid #2a2a2a;
  cursor:pointer;user-select:none;transition:background .1s}
.cbe-item:hover{background:#1a1a2a}
.cbe-item:last-child{border-bottom:none}
.cbe-item-title{flex:1;color:#ccc;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cbe-item-date{color:#666;font-size:12px;flex-shrink:0}

.cbe-item input[type="checkbox"],.cbe-group-hdr input[type="checkbox"]{
  width:16px;height:16px;accent-color:#10a37f;cursor:pointer;flex-shrink:0}

.cbe-progress-wrap{margin:20px 0}
.cbe-progress-bar{height:8px;background:#333;border-radius:4px;overflow:hidden;margin-bottom:8px}
.cbe-progress-fill{height:100%;background:linear-gradient(90deg,#10a37f,#2ecc71);border-radius:4px;transition:width .3s}
.cbe-progress-info{display:flex;justify-content:space-between;font-size:13px;color:#999;margin-bottom:4px}
.cbe-progress-current{color:#ccc;font-size:13px;margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cbe-progress-detail{color:#999;font-size:12px;margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:16px}
.cbe-progress-url{color:#666;font-size:11px;font-family:monospace;margin-bottom:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:14px}

.cbe-actions{display:flex;gap:8px;margin-top:8px}

.cbe-scan-status{display:flex;align-items:center;gap:10px;margin-top:12px;color:#999;font-size:13px}
.cbe-spinner{width:18px;height:18px;border:2px solid #444;border-top-color:#10a37f;border-radius:50%;animation:cbe-spin .8s linear infinite}
@keyframes cbe-spin{to{transform:rotate(360deg)}}

.cbe-done-stats{background:#1a2a1a;border:1px solid #2a4a2a;border-radius:8px;padding:16px;margin-bottom:16px}
.cbe-done-stats h4{color:#2ecc71;margin-bottom:8px;font-size:14px}
.cbe-done-stats p{margin:4px 0;font-size:13px}
.cbe-done-errors{background:#2a1a1a;border:1px solid #4a2a2a;border-radius:8px;padding:16px;margin-bottom:16px}
.cbe-done-errors h4{color:#e74c3c;margin-bottom:8px;font-size:14px}
.cbe-done-errors ul{list-style:none;padding:0;max-height:100px;overflow-y:auto}
.cbe-done-errors li{padding:2px 0;font-size:12px;color:#c0392b}

.cbe-filters{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;align-items:center}
.cbe-filters-label{color:#888;font-size:12px;margin-right:2px;white-space:nowrap}
.cbe-filter-pill{background:#2a2a2a;border:1px solid #444;border-radius:16px;padding:4px 12px;font-size:12px;
  color:#999;cursor:pointer;transition:all .15s;user-select:none}
.cbe-filter-pill.is-active{background:#1a3a2a;border-color:#10a37f;color:#2ecc71}
.cbe-filter-pill:hover{background:#333}
.cbe-hidden{display:none!important}
`;

  if (typeof GM_addStyle === 'function') GM_addStyle(css);
  else { const el = document.createElement('style'); el.textContent = css; document.head.appendChild(el); }
}

/* ═══════════════════════════════════════════════════════════════
   UI — Panel
   ═══════════════════════════════════════════════════════════════ */

let panelEl = null;

function showPanel() {
  if (panelEl) { panelEl.style.display = 'flex'; return; }

  panelEl = document.createElement('div');
  panelEl.id = 'cbe-overlay';
  panelEl.innerHTML = `
    <div class="cbe-panel">
      <div class="cbe-hdr">
        <h2>ChatGPT Bulk Exporter</h2>
        <button class="cbe-close" id="cbe-close-btn">&times;</button>
      </div>
      <div id="cbe-body"></div>
    </div>`;
  document.body.appendChild(panelEl);

  panelEl.querySelector('#cbe-close-btn').addEventListener('click', hidePanel);
  panelEl.addEventListener('click', (e) => { if (e.target === panelEl) hidePanel(); });

  S.phase = 'scan';
  refreshProjects();
  renderBody();
}

function refreshProjects() {
  const links = document.querySelectorAll('nav a[href*="/g/g-p-"]');
  const seen = new Set();
  S.availableProjects = [];
  links.forEach((link) => {
    const href = link.getAttribute('href') || '';
    const match = href.match(/\/g\/(g-p-[a-f0-9]+)/);
    if (match && !seen.has(match[1])) {
      seen.add(match[1]);
      const name = link.textContent.trim();
      if (name) S.availableProjects.push({ id: match[1], name });
    }
  });
  S.projectsLoaded = true;
}

function hidePanel() {
  if (panelEl) panelEl.style.display = 'none';
}

function renderBody() {
  const body = document.getElementById('cbe-body');
  if (!body) return;

  switch (S.phase) {
    case 'scan': renderScan(body); break;
    case 'selecting': renderSelect(body); break;
    case 'exporting': renderExporting(body); break;
    case 'paused': renderExporting(body); break;
    case 'done': renderDone(body); break;
    default: renderScan(body);
  }
}

/* ── Scan phase ──────────────────────────────────────────────── */

function renderScan(body) {
  const today = new Date().toISOString().slice(0, 10);

  refreshProjects();
  let projectOptions = '<option value="">All Conversations</option>';
  for (const p of S.availableProjects) {
    const sel = S.scanProjectId === p.id ? ' selected' : '';
    projectOptions += `<option value="${esc(p.id)}"${sel}>${esc(p.name)}</option>`;
  }

  body.innerHTML = `
    <div class="cbe-section">
      <h3>Step 1: Scan Conversations</h3>
      <p>Choose a source and date range. Conversations are filtered by last activity date and scanning stops as soon as older chats are reached.</p>
      <div class="cbe-dates">
        <label>Source
          <select id="cbe-source">${projectOptions}</select>
        </label>
      </div>
      <div class="cbe-dates">
        <label>From<input type="date" id="cbe-from" max="${today}"></label>
        <label>To<input type="date" id="cbe-to" max="${today}" value="${today}"></label>
      </div>
      <button class="cbe-btn cbe-btn--primary" id="cbe-scan-btn">Scan Conversations</button>
      <div id="cbe-scan-status" style="display:none" class="cbe-scan-status">
        <div class="cbe-spinner"></div>
        <span>Scanning… <strong id="cbe-scan-found">0</strong> found</span>
      </div>
    </div>`;

  body.querySelector('#cbe-scan-btn').addEventListener('click', runScan);
}

async function runScan() {
  const scanBtn = document.getElementById('cbe-scan-btn');
  const status = document.getElementById('cbe-scan-status');
  if (!scanBtn || !status) return;

  const projectId = document.getElementById('cbe-source')?.value || '';
  const fromVal = document.getElementById('cbe-from')?.value;
  const toVal = document.getElementById('cbe-to')?.value;
  const dateFrom = fromVal ? new Date(fromVal).getTime() : 0;
  const dateTo = toVal ? new Date(toVal + 'T23:59:59').getTime() : Infinity;

  S.scanProjectId = projectId || null;
  S.scanProjectName = projectId
    ? (S.availableProjects.find((p) => p.id === projectId)?.name || `Project ${projectId.slice(4, 12)}`)
    : null;
  S.scanDateFrom = fromVal || null;
  S.scanDateTo = toVal || null;

  scanBtn.disabled = true;
  status.style.display = 'flex';

  try {
    let conversations;
    if (projectId) {
      conversations = await fetchProjectConvs(projectId, dateFrom, dateTo, (found) => {
        const el = document.getElementById('cbe-scan-found');
        if (el) el.textContent = found;
      });
    } else {
      conversations = await fetchAllConversations(dateFrom, dateTo, (found) => {
        const el = document.getElementById('cbe-scan-found');
        if (el) el.textContent = found;
      });
    }

    S.conversations = conversations.map((c) => {
      const gid = c.gizmo_id || c.conversation_template_id;
      const projName = S.scanProjectName
        || ((gid && gid.startsWith('g-p-'))
          ? (S.availableProjects.find((p) => p.id === gid)?.name || `Project ${gid.slice(4, 12)}`)
          : null);
      return { ...c, _projectName: projName };
    });

    S.selected.clear();
    S.lastClickIdx = -1;
    buildFlatOrder();
    S.phase = 'selecting';
    renderBody();
  } catch (err) {
    console.error('Scan failed:', err);
    status.innerHTML = `<span style="color:#e74c3c">Scan failed: ${esc(err.message)}</span>`;
    scanBtn.disabled = false;
  }
}

function buildFlatOrder() {
  const groups = groupByProject(S.conversations);
  S.flatOrder = [];
  for (const [, items] of groups) S.flatOrder.push(...items);
}

function groupByProject(convs) {
  const groups = new Map();
  for (const c of convs) {
    const key = c._projectName || '_No Project';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => {
    if (a === '_No Project') return 1;
    if (b === '_No Project') return -1;
    return a.localeCompare(b);
  });
  return sorted;
}

/* ── Select phase ────────────────────────────────────────────── */

function renderSelect(body) {
  const groups = groupByProject(S.conversations);

  let listHTML = '';
  let globalIdx = 0;

  for (const [projName, items] of groups) {
    const icon = projName === '_No Project' ? '💬' : '📁';
    const label = projName === '_No Project' ? 'No Project' : projName;

    listHTML += `<div class="cbe-group-hdr" data-project="${esc(projName)}">
      <input type="checkbox" class="cbe-group-cb" data-project="${esc(projName)}">
      <span class="cbe-folder-icon">${icon}</span>
      <span class="cbe-group-name">${esc(label)}</span>
      <span class="cbe-group-count">${items.length}</span>
    </div>`;

    for (const c of items) {
      listHTML += `<div class="cbe-item" data-idx="${globalIdx}" data-id="${c.id}">
        <input type="checkbox" class="cbe-item-cb" data-id="${c.id}" data-idx="${globalIdx}">
        <span class="cbe-item-title" title="${esc(c.title || 'Untitled')}">${esc(c.title || 'Untitled')}</span>
        <span class="cbe-item-date">${esc(fmtDate(c.update_time))}</span>
      </div>`;
      globalIdx++;
    }
  }

  const sourceLabel = S.scanProjectName || 'All Conversations';

  body.innerHTML = `
    <div class="cbe-section">
      <h3>Step 2: Select Conversations</h3>
      <div class="cbe-toolbar">
        <span class="cbe-info">Found <strong>${S.conversations.length}</strong> conversations in "${esc(sourceLabel)}"</span>
        <button class="cbe-btn" id="cbe-sel-all">Select All</button>
        <button class="cbe-btn" id="cbe-desel-all">Deselect All</button>
        <button class="cbe-btn" id="cbe-invert">Invert</button>
        <span style="color:#e0e0e0;font-size:13px">Selected: <strong id="cbe-sel-count">0</strong></span>
      </div>
      <div class="cbe-list">${listHTML}</div>
      <div class="cbe-actions">
        <button class="cbe-btn" id="cbe-back-scan">Back to Scan</button>
        <button class="cbe-btn cbe-btn--primary" id="cbe-export-btn" disabled>Export Selected (0)</button>
      </div>
    </div>`;

  body.querySelector('#cbe-sel-all').addEventListener('click', selectAll);
  body.querySelector('#cbe-desel-all').addEventListener('click', deselectAll);
  body.querySelector('#cbe-invert').addEventListener('click', invertSelection);
  body.querySelector('#cbe-back-scan').addEventListener('click', () => { S.phase = 'scan'; renderBody(); });
  body.querySelector('#cbe-export-btn').addEventListener('click', startExport);

  body.querySelectorAll('.cbe-group-cb').forEach((cb) => {
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleProject(cb.dataset.project);
    });
  });
  body.querySelectorAll('.cbe-group-hdr').forEach((hdr) => {
    hdr.addEventListener('click', (e) => {
      if (e.target.tagName === 'INPUT') return;
      const cb = hdr.querySelector('.cbe-group-cb');
      if (cb) toggleProject(cb.dataset.project);
    });
  });

  body.querySelectorAll('.cbe-item-cb').forEach((cb) => {
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleItem(cb.dataset.id, parseInt(cb.dataset.idx, 10), e.shiftKey);
    });
  });
  body.querySelectorAll('.cbe-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      if (e.target.tagName === 'INPUT') return;
      const cb = item.querySelector('.cbe-item-cb');
      if (cb) toggleItem(cb.dataset.id, parseInt(cb.dataset.idx, 10), e.shiftKey);
    });
  });
}

/* ── Export phase ─────────────────────────────────────────────── */

function renderExporting(body) {
  const list = selectedList();
  const total = list.length;
  const isPaused = S.phase === 'paused';

  body.innerHTML = `
    <div class="cbe-section">
      <h3>Step 3: Exporting${isPaused ? ' (Paused)' : ''}</h3>
      <div class="cbe-progress-wrap">
        <div class="cbe-progress-info">
          <span id="cbe-prog-text">0 / ${total}</span>
          <span id="cbe-prog-eta"></span>
        </div>
        <div class="cbe-progress-bar"><div class="cbe-progress-fill" id="cbe-prog-fill" style="width:0%"></div></div>
        <div class="cbe-progress-current" id="cbe-prog-current">Preparing...</div>
        <div class="cbe-progress-detail" id="cbe-prog-detail"></div>
        <div class="cbe-progress-url" id="cbe-prog-url"></div>
      </div>
      <div class="cbe-actions">
        ${isPaused
          ? `<button class="cbe-btn cbe-btn--primary" id="cbe-resume-btn">Resume</button>`
          : `<button class="cbe-btn" id="cbe-pause-btn">Pause</button>`
        }
        <button class="cbe-btn cbe-btn--danger" id="cbe-cancel-btn">Cancel</button>
      </div>
    </div>`;

  if (isPaused) {
    body.querySelector('#cbe-resume-btn')?.addEventListener('click', resumeExport);
  } else {
    body.querySelector('#cbe-pause-btn')?.addEventListener('click', () => {
      S.exportPaused = true;
      S.phase = 'paused';
      renderBody();
    });
  }

  body.querySelector('#cbe-cancel-btn')?.addEventListener('click', () => {
    S.exportAborted = true;
    S.exportPaused = false;
    S.phase = 'done';
    renderBody();
  });
}

function updateProgress(current, total, title) {
  const fill = document.getElementById('cbe-prog-fill');
  const text = document.getElementById('cbe-prog-text');
  const eta = document.getElementById('cbe-prog-eta');
  const cur = document.getElementById('cbe-prog-current');

  const pct = total > 0 ? ((current + 1) / total * 100) : 0;

  if (fill) fill.style.width = `${pct}%`;
  if (text) text.textContent = `${current + 1} / ${total}`;
  if (cur) cur.textContent = `Current: "${title}"`;

  if (eta && current > 0) {
    const elapsed = Date.now() - S.exportStartTime;
    const perItem = elapsed / (current + 1);
    const remaining = perItem * (total - current - 1);
    eta.textContent = `~${fmtDuration(remaining)} remaining`;
  }
}

/* ── Done phase ──────────────────────────────────────────────── */

function renderDone(body) {
  const elapsed = Date.now() - S.exportStartTime;

  let errHTML = '';
  if (S.exportErrors.length) {
    const items = S.exportErrors.map((e) => `<li>"${esc(e.title)}": ${esc(e.error)}</li>`).join('');
    errHTML = `<div class="cbe-done-errors"><h4>${S.exportErrors.length} Error(s)</h4><ul>${items}</ul></div>`;
  }

  body.innerHTML = `
    <div class="cbe-section">
      <h3>Export ${S.exportAborted ? 'Cancelled' : 'Complete'}</h3>
      <div class="cbe-done-stats">
        <h4>${S.exportAborted ? 'Partial Export' : 'Success'}</h4>
        <p>Conversations exported: <strong>${S.exportedCount}</strong></p>
        <p>Time elapsed: <strong>${fmtDuration(elapsed)}</strong></p>
      </div>
      ${errHTML}
      <div class="cbe-actions">
        ${S.exportedCount > 0 ? `<button class="cbe-btn cbe-btn--primary" id="cbe-download-btn">Download ZIP</button>` : ''}
        <button class="cbe-btn" id="cbe-startover-btn">Start Over</button>
      </div>
    </div>`;

  body.querySelector('#cbe-download-btn')?.addEventListener('click', downloadZip);
  body.querySelector('#cbe-startover-btn')?.addEventListener('click', () => {
    S.zipFiles = null;
    S.phase = 'scan';
    clearState();
    renderBody();
  });
}

/* ═══════════════════════════════════════════════════════════════
   Initialization
   ═══════════════════════════════════════════════════════════════ */

function injectTrigger() {
  if (document.getElementById('cbe-trigger')) return;

  const btn = document.createElement('button');
  btn.id = 'cbe-trigger';
  btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
  </svg>Bulk Export`;
  btn.addEventListener('click', showPanel);
  document.body.appendChild(btn);
}

injectCSS();

const initObserver = new MutationObserver(() => {
  if (document.body && !document.getElementById('cbe-trigger')) injectTrigger();
});
if (document.body) injectTrigger();
else initObserver.observe(document.documentElement, { childList: true, subtree: true });

})();
