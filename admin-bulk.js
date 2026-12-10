/* =============================================
   화서문화유산연구원 | admin-bulk.js
   엑셀(CSV) + 첨부파일 → 게시글 일괄 등록
   모든 첨부파일과 게시글 JSON을 "커밋 1개"로 한 번에 저장합니다.
   ============================================= */
(function () {
  'use strict';

  const API = 'https://api.github.com';
  const { GITHUB_OWNER: OWNER, GITHUB_REPO: REPO, GITHUB_BRANCH: BRANCH } = SITE_CONFIG;

  // 게시판 정의 (slug → 이름 / 데이터 파일 / 첨부 폴더)
  const BOARDS = {
    surface:    { name: '지표조사',     file: SITE_CONFIG.DATA_FILE_SURVEY1, folder: '0301_surface_survey' },
    excavation: { name: '발굴조사',     file: SITE_CONFIG.DATA_FILE_SURVEY2, folder: '0302_excavation_surv' },
    academic:   { name: '학술연구용역', file: SITE_CONFIG.DATA_FILE_SURVEY3, folder: '0303_academic' },
    report:     { name: '발간보고서',   file: SITE_CONFIG.DATA_FILE_REPORT,  folder: '0401_publications' },
    news:       { name: '학계소식',     file: SITE_CONFIG.DATA_FILE_NEWS,    folder: 'news' },
    free:       { name: '자유게시판',   file: SITE_CONFIG.DATA_FILE_FREE,    folder: 'free' },
    notice:     { name: '공지사항',     file: SITE_CONFIG.DATA_FILE_NOTICE,  folder: 'notice' },
  };
  const BOARD_ALIASES = {};
  Object.entries(BOARDS).forEach(([slug, b]) => {
    BOARD_ALIASES[slug] = slug;
    BOARD_ALIASES[b.name.replace(/\s/g, '')] = slug;
  });
  Object.assign(BOARD_ALIASES, { '공지': 'notice', '자유': 'free', '보고서': 'report', '학술연구': 'academic', '학술용역': 'academic' });

  const COLS = ['게시판', '제목', '날짜', '작성자', '공지', '내용', '첨부파일'];
  const MAX_FILE = 50 * 1024 * 1024; // GitHub API 실사용 한도 고려

  let rows = [];               // 검증된 행
  let files = new Map();       // NFC 소문자 파일명 → File
  let existingTitles = {};     // board → Set(title) (중복 경고용)

  const $ = id => document.getElementById(id);
  const nfc = s => String(s == null ? '' : s).normalize('NFC');
  const keyOf = name => nfc(name).trim().toLowerCase();
  const esc = s => nfc(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const token = () => localStorage.getItem('hwaseo_token') || '';

  // ── 초기화 ───────────────────────────────────
  document.addEventListener('DOMContentLoaded', () => {
    if (!token()) { $('need-login').style.display = 'block'; return; }
    $('bulk-main').style.display = 'block';

    $('btn-template').onclick = downloadTemplate;
    bindDrop('drop-sheet', 'input-sheet', fl => fl[0] && readSheet(fl[0]));
    bindDrop('drop-files', 'input-files', addFiles);
    $('btn-folder').onclick = () => $('input-folder').click();
    $('input-folder').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
    $('btn-clear-files').onclick = () => { files.clear(); renderFiles(); validate(); };
    $('btn-upload').onclick = runUpload;

    preloadTitles();
  });

  function bindDrop(dropId, inputId, cb) {
    const drop = $(dropId), input = $(inputId);
    drop.onclick = () => input.click();
    input.onchange = e => { cb(e.target.files); e.target.value = ''; };
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); cb(e.dataTransfer.files); };
  }

  // 기존 제목 미리 읽기 (중복 경고용, 실패해도 무시)
  async function preloadTitles() {
    await Promise.all(Object.entries(BOARDS).map(async ([slug, b]) => {
      try {
        const res = await fetch(`https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/${b.file}?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) return;
        const posts = await res.json();
        existingTitles[slug] = new Set(posts.map(p => nfc(p.title).trim()));
      } catch (e) { /* 무시 */ }
    }));
    if (rows.length) validate();
  }

  // ── 양식 다운로드 ─────────────────────────────
  function downloadTemplate() {
    const sample = [
      COLS,
      ['발굴조사', '화성 ○○리 123번지 유적 발굴조사', '2026.12.10', '관리자', '', '조사명 : 화성 ○○리 123번지 유적\n조사기간 : 2026.10.01 ~ 2026.11.30\n조사면적 : 1,200㎡', '현장사진1.jpg, 현장사진2.jpg'],
      ['학계소식', '[한국고고학회] 2026년 정기학술대회 안내', '2026-12-09', '관리자', '', '학술대회 일정을 안내드립니다.\n자세한 내용은 첨부파일을 확인하세요.', '안내문.pdf'],
      ['공지사항', '연말 휴무 안내', '2026.12.08', '관리자', 'Y', '12월 31일부터 1월 2일까지 휴무입니다.', ''],
    ];
    const guide = [
      ['열', '설명'],
      ['게시판', '지표조사 / 발굴조사 / 학술연구용역 / 발간보고서 / 학계소식 / 자유게시판 / 공지사항 중 하나 (필수)'],
      ['제목', '게시글 제목 (필수)'],
      ['날짜', '2026.12.10 또는 2026-12-10 형식. 비우면 등록하는 날 날짜'],
      ['작성자', '비우면 "관리자"'],
      ['공지', 'Y 이면 공지로 등록되어 목록 상단에 고정 (비우면 일반 글)'],
      ['내용', '본문. 셀 안에서 줄바꿈(Alt+Enter) 하면 문단이 나뉩니다. <p>로 시작하는 HTML도 그대로 사용 가능 (필수)'],
      ['첨부파일', '파일 이름을 쉼표로 구분. 일괄 등록 화면 3단계에서 같은 이름의 실제 파일을 선택해야 함'],
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(sample);
    ws['!cols'] = [{ wch: 12 }, { wch: 40 }, { wch: 12 }, { wch: 10 }, { wch: 6 }, { wch: 60 }, { wch: 30 }];
    XLSX.utils.book_append_sheet(wb, ws, '게시글');
    const ws2 = XLSX.utils.aoa_to_sheet(guide);
    ws2['!cols'] = [{ wch: 10 }, { wch: 100 }];
    XLSX.utils.book_append_sheet(wb, ws2, '작성방법');
    XLSX.writeFile(wb, '게시글_일괄등록_양식.xlsx');
  }

  // ── 엑셀 읽기 ─────────────────────────────────
  async function readSheet(file) {
    try {
      const buf = await file.arrayBuffer();
      let wb;
      if (/\.csv$/i.test(file.name)) {
        // CSV: UTF-8 우선, 깨지면 EUC-KR(엑셀 기본 저장)로 재시도
        let text = new TextDecoder('utf-8').decode(buf);
        if (text.includes('�')) text = new TextDecoder('euc-kr').decode(buf);
        wb = XLSX.read(text.replace(/^﻿/, ''), { type: 'string', raw: true });
      } else {
        wb = XLSX.read(buf, { type: 'array', cellDates: true });
      }
      const ws = wb.Sheets[wb.SheetNames[0]];
      const raw = XLSX.utils.sheet_to_json(ws, { defval: '', raw: true });
      rows = raw
        .map((r, i) => normalizeRow(r, i + 2))
        .filter(r => r.title || r.content || r.boardRaw);
      $('sheet-summary').innerHTML = `<b>${esc(file.name)}</b> · ${rows.length}건 읽음`;
      validate();
    } catch (e) {
      $('sheet-summary').innerHTML = `<span class="msg-err">파일을 읽지 못했습니다: ${esc(e.message)}</span>`;
    }
  }

  function pick(r, ...names) {
    for (const k of Object.keys(r)) {
      const kk = nfc(k).replace(/\s/g, '');
      if (names.includes(kk)) return r[k];
    }
    return '';
  }

  function normalizeRow(r, line) {
    const boardRaw = nfc(pick(r, '게시판', 'board')).trim();
    const attachRaw = nfc(pick(r, '첨부파일', '첨부', 'attachments'));
    return {
      line,
      boardRaw,
      board: BOARD_ALIASES[boardRaw.replace(/\s/g, '')] || BOARD_ALIASES[boardRaw.toLowerCase()] || '',
      title: nfc(pick(r, '제목', 'title')).trim(),
      date: normDate(pick(r, '날짜', '작성일', 'date')),
      author: nfc(pick(r, '작성자', 'author')).trim() || '관리자',
      notice: /^(y|yes|o|1|true|공지|예|ㅇ)$/i.test(nfc(pick(r, '공지', 'notice')).trim()),
      content: nfc(pick(r, '내용', '본문', 'content')).replace(/\r\n?/g, '\n').trim(),
      attachNames: attachRaw.split(/[,;\n]/).map(s => s.trim()).filter(Boolean),
      errors: [], warns: [],
    };
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function today() { const d = new Date(); return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`; }

  function normDate(v) {
    if (v === '' || v == null) return '';
    if (v instanceof Date && !isNaN(v)) {
      // SheetJS cellDates는 UTC 자정 기준 → 반올림 보정
      const d = new Date(v.getTime() + 12 * 3600 * 1000);
      return `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
    }
    if (typeof v === 'number' && v > 20000 && v < 80000) { // 엑셀 날짜 일련번호
      const d = new Date(Math.round((v - 25569) * 86400 * 1000));
      return `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
    }
    const m = nfc(v).trim().match(/^(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
    if (m) return `${m[1]}.${pad(m[2])}.${pad(m[3])}`;
    return 'INVALID:' + v;
  }

  // ── 첨부파일 ──────────────────────────────────
  function addFiles(list) {
    Array.from(list).forEach(f => {
      if (f.name.startsWith('.')) return; // .DS_Store 등
      files.set(keyOf(f.name), f);
    });
    renderFiles();
    validate();
  }

  function renderFiles() {
    const arr = [...files.values()];
    const total = arr.reduce((s, f) => s + f.size, 0);
    $('files-list').innerHTML = arr.length
      ? `<b>${arr.length}개</b> 선택됨 (${GithubDB.formatBytes(total)}) — ` + arr.map(f => esc(f.name)).join(', ')
      : '';
  }

  // ── 검증 + 미리보기 ───────────────────────────
  function validate() {
    const seen = new Set();
    rows.forEach(r => {
      r.errors = []; r.warns = [];
      if (!r.board) r.errors.push(r.boardRaw ? `알 수 없는 게시판 "${r.boardRaw}"` : '게시판 없음');
      if (!r.title) r.errors.push('제목 없음');
      if (!r.content) r.errors.push('내용 없음');
      if (r.date.startsWith('INVALID:')) r.errors.push(`날짜 형식 오류 "${r.date.slice(8)}"`);
      r.attachNames.forEach(n => {
        const f = files.get(keyOf(n));
        if (!f) r.errors.push(`첨부파일 "${n}" 미선택`);
        else if (f.size > MAX_FILE) r.errors.push(`"${n}" 50MB 초과`);
      });
      if (!r.date) r.warns.push('날짜 없음 → 오늘 날짜');
      const k = r.board + '|' + r.title;
      if (r.board && r.title) {
        if (seen.has(k)) r.warns.push('엑셀 안에 같은 제목이 또 있음');
        if (existingTitles[r.board] && existingTitles[r.board].has(r.title)) r.warns.push('이미 같은 제목의 글이 있음');
        seen.add(k);
      }
    });
    renderPreview();
  }

  function renderPreview() {
    const body = $('preview-body');
    if (!rows.length) {
      $('preview-box').style.display = 'none';
      $('preview-summary').textContent = '엑셀을 올리면 여기에 미리보기가 표시됩니다.';
      $('btn-upload').disabled = true;
      return;
    }
    $('preview-box').style.display = 'block';
    body.innerHTML = rows.map(r => {
      const cls = r.errors.length ? 'err' : r.warns.length ? 'warn' : '';
      const check = r.errors.map(e => `<div class="msg-err">✕ ${esc(e)}</div>`).join('')
                  + r.warns.map(e => `<div class="msg-warn">! ${esc(e)}</div>`).join('')
                  || '<span style="color:var(--color-green)">✓</span>';
      return `<tr class="${cls}">
        <td>${r.line}</td>
        <td>${r.board ? `<span class="tag">${BOARDS[r.board].name}</span>` : esc(r.boardRaw)}${r.notice ? ' <span class="tag notice">공지</span>' : ''}</td>
        <td>${esc(r.title)}</td>
        <td>${esc(r.date && !r.date.startsWith('INVALID:') ? r.date : (r.date ? r.date.slice(8) : ''))}</td>
        <td>${esc(r.author)}</td>
        <td class="content"><div>${esc(r.content.replace(/<[^>]+>/g, ' ').slice(0, 200))}</div></td>
        <td>${r.attachNames.map(esc).join('<br>')}</td>
        <td>${check}</td>
      </tr>`;
    }).join('');

    const bad = rows.filter(r => r.errors.length).length;
    const byBoard = {};
    rows.forEach(r => { if (r.board) byBoard[r.board] = (byBoard[r.board] || 0) + 1; });
    const parts = Object.entries(byBoard).map(([b, n]) => `${BOARDS[b].name} ${n}`).join(' · ');
    $('preview-summary').innerHTML = `총 <b>${rows.length}건</b> (${parts})` +
      (bad ? ` · <span class="msg-err" style="font-size:inherit">오류 ${bad}건 — 빨간 줄을 고친 뒤 엑셀을 다시 올리거나 첨부파일을 추가하세요</span>` : ' · 모두 정상');
    $('btn-upload').disabled = bad > 0;
    $('upload-hint').textContent = bad ? '' : `${rows.length}건을 한 번에 등록합니다.`;
  }

  // ── GitHub Git Data API ───────────────────────
  async function gh(path, opts = {}) {
    const res = await fetch(`${API}/repos/${OWNER}/${REPO}${path}`, {
      ...opts,
      headers: {
        'Authorization': `token ${token()}`,
        'Accept': opts.accept || 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const e = new Error(`${res.status} ${err.message || res.statusText}`);
      e.status = res.status;
      throw e;
    }
    return opts.accept === 'application/vnd.github.raw+json' ? res.text() : res.json();
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(file);
    });
  }

  function textToHtml(text) {
    if (/^\s*<[a-zA-Z]/.test(text)) return text; // 이미 HTML
    return text.split('\n').map(line => line.trim() ? `<p>${esc(line)}</p>` : '<p><br></p>').join('');
  }

  function log(msg) {
    const el = $('log');
    el.style.display = 'block';
    el.textContent += msg + '\n';
    el.scrollTop = el.scrollHeight;
  }
  function progress(p) {
    $('progress').style.display = 'block';
    $('progress').firstElementChild.style.width = Math.round(p * 100) + '%';
  }

  async function runUpload() {
    if (rows.some(r => r.errors.length)) return;
    const order = document.querySelector('input[name=order]:checked').value;
    const btn = $('btn-upload');
    btn.disabled = true;
    btn.textContent = '등록 중... 창을 닫지 마세요';
    $('log').textContent = '';

    try {
      // 1) 첨부파일 → blob (같은 파일은 한 번만)
      const needed = [];
      rows.forEach(r => r.attachNames.forEach(n => {
        const f = files.get(keyOf(n));
        if (!needed.some(x => x.board === r.board && x.file === f)) needed.push({ board: r.board, file: f });
      }));
      const totalSteps = needed.length + 3;
      let step = 0;
      const base = Date.now();
      const uploaded = new Map(); // board|key → attachment 객체
      const treeEntries = [];

      log(`첨부파일 ${needed.length}개 업로드 시작`);
      for (let i = 0; i < needed.length; i++) {
        const { board, file } = needed[i];
        const safe = `${base + i}_${nfc(file.name).replace(/[^a-zA-Z0-9._\-가-힣]/g, '_')}`;
        const path = `assets/${BOARDS[board].folder}/${safe}`;
        const content = await fileToBase64(file);
        const blob = await gh('/git/blobs', { method: 'POST', body: JSON.stringify({ content, encoding: 'base64' }) });
        treeEntries.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
        uploaded.set(board + '|' + keyOf(file.name), {
          path,
          rawUrl: `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/${path}`,
          pagesUrl: `https://${OWNER}.github.io/${REPO}/${path}`,
          name: nfc(file.name),
          size: file.size,
          isImage: (file.type || '').startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp)$/i.test(file.name),
        });
        log(`  [${i + 1}/${needed.length}] ${file.name} (${GithubDB.formatBytes(file.size)})`);
        progress(++step / totalSteps);
      }

      // 2) 새 게시글 객체 만들기
      const newByBoard = {};
      rows.forEach((r, i) => {
        (newByBoard[r.board] = newByBoard[r.board] || []).push({
          id: 'post_' + (base + i),
          type: r.notice ? '공지' : '',
          title: r.title,
          date: r.date || today(),
          author: r.author,
          content: textToHtml(r.content),
          attachments: r.attachNames.map(n => uploaded.get(r.board + '|' + keyOf(n))),
        });
      });

      // 3) 최신 JSON 읽어서 합치고 → 커밋 1개 (충돌 시 최대 3번 재시도)
      for (let attempt = 1; ; attempt++) {
        try {
          const ref = await gh(`/git/ref/heads/${BRANCH}`);
          const headSha = ref.object.sha;
          const headCommit = await gh(`/git/commits/${headSha}`);
          progress(++step / totalSteps);

          const entries = [...treeEntries];
          for (const [board, newPosts] of Object.entries(newByBoard)) {
            const filePath = BOARDS[board].file;
            const dir = filePath.split('/').slice(0, -1).join('/');
            const listing = await gh(`/contents/${dir}?ref=${headSha}`);
            const meta = listing.find(x => x.path === filePath);
            let posts = [];
            if (meta) posts = JSON.parse(await gh(`/git/blobs/${meta.sha}`, { accept: 'application/vnd.github.raw+json' }) || '[]');
            const merged = merge(posts, newPosts, order);
            const blob = await gh('/git/blobs', {
              method: 'POST',
              body: JSON.stringify({ content: JSON.stringify(merged, null, 2), encoding: 'utf-8' }),
            });
            entries.push({ path: filePath, mode: '100644', type: 'blob', sha: blob.sha });
            log(`${BOARDS[board].name}: 기존 ${posts.length}건 + 새 글 ${newPosts.length}건`);
          }

          const tree = await gh('/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: headCommit.tree.sha, tree: entries }) });
          const summary = Object.entries(newByBoard).map(([b, p]) => `${BOARDS[b].name} ${p.length}건`).join(', ');
          const commit = await gh('/git/commits', {
            method: 'POST',
            body: JSON.stringify({ message: `게시글 일괄 등록: ${summary}`, tree: tree.sha, parents: [headSha] }),
          });
          await gh(`/git/refs/heads/${BRANCH}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
          progress(1);
          log(`\n✅ 완료! ${rows.length}건 등록 (커밋 ${commit.sha.slice(0, 7)})`);
          log('사이트에 반영되기까지 1~2분 걸릴 수 있습니다.');
          btn.textContent = '등록 완료';
          rows = []; files.clear(); renderFiles();
          $('preview-box').style.display = 'none';
          $('preview-summary').innerHTML = '<b style="color:var(--color-green)">등록이 끝났습니다.</b> 다른 엑셀을 올리면 계속 등록할 수 있습니다.';
          $('sheet-summary').textContent = '';
          preloadTitles();
          return;
        } catch (e) {
          if (attempt < 3 && (e.status === 422 || e.status === 409)) {
            log(`다른 변경과 겹쳐 다시 시도합니다 (${attempt}/3)`);
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      log(`\n❌ 실패: ${e.message}\n아무 것도 반영되지 않았습니다. 다시 시도해 주세요.`);
      if (e.status === 401 || e.status === 403 || e.status === 404) {
        log('토큰 권한을 확인하세요 (Contents: Read and write 권한 필요). 관리자 페이지에서 다시 로그인해 보세요.');
      }
      btn.disabled = false;
      btn.textContent = '🚀 일괄 등록하기';
    }
  }

  // 새 글 합치기
  function merge(existing, newPosts, order) {
    const key = p => (p.date || '').replace(/\D/g, '');
    if (order === 'date') {
      // 기존 순서는 유지하고, 새 글을 날짜에 맞는 위치(같은 날짜 글들 중 맨 앞)에 끼워넣기
      const out = [...existing];
      [...newPosts].sort((a, b) => key(a).localeCompare(key(b))).forEach(np => {
        let idx = out.findIndex(p => key(p) <= key(np));
        if (idx === -1) idx = out.length;
        out.splice(idx, 0, np);
      });
      return out;
    }
    // 맨 위에 추가: 새 글끼리는 날짜 최신순 (같은 날짜면 엑셀 순서)
    const sorted = newPosts.map((p, i) => [p, i])
      .sort((a, b) => key(b[0]).localeCompare(key(a[0])) || a[1] - b[1])
      .map(x => x[0]);
    return [...sorted, ...existing];
  }
})();
