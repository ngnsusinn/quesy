window.grading = (() => {
  const el = (name) => document.getElementById('grading-' + name);
  const setVisible = (name, visible) => el(name).classList.toggle('hidden', !visible);
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const path = (id) => encodeURIComponent(id);
  const roman = { 1: 'I', 2: 'II', 3: 'III' };
  let book;
  let generation = 0;
  let pendingScan;
  let stream;
  let cameraGeneration = 0;
  let audio;
  let cameraTimer;
  let cameraBusy = false;
  let lastCameraScan;
  const previewTimers = new Map();

  function status(message = '', error = false) {
    el('status').textContent = message;
    el('status').classList.toggle('text-rose-700', error);
  }

  async function request(url, { body, raw = false, method = 'GET', publicApi = false } = {}) {
    const headers = app.auth.getAuthHeaders();
    if (body instanceof FormData) delete headers['Content-Type'];
    const response = await app.request('/api/v1' + (publicApi ? '' : '/grading') + url, {
      method, headers, body: body instanceof FormData ? body : JSON.stringify(body), cache: 'no-store'
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const errors = Array.isArray(data?.detail) ? data.detail.map((item) => item.msg).join(' · ') : '';
      throw new Error(errors || data?.detail || 'Không thể thực hiện thao tác.');
    }
    return raw ? response.blob() : response.json();
  }

  function run(action) {
    const current = generation;
    return action().catch((error) => {
      if (current === generation) status(error.message, true);
    });
  }

  function options(name, items, placeholder, selected = '') {
    const select = el(name);
    select.replaceChildren(new Option(placeholder, ''), ...items.map(([value, label]) => new Option(label, value)));
    select.value = selected;
  }

  async function loadClasses(selected = '') {
    const current = generation;
    const classes = await request('/classrooms');
    if (current !== generation) return;
    options('class', classes.map((row) => [row.id, row.name + ' · ' + row.academic_year]), 'Chọn lớp', selected);
    if (selected) await loadSessions();
    else status(classes.length ? 'Chọn lớp để mở kỳ chấm.' : 'Tạo lớp để nhập danh sách học sinh.');
  }

  async function loadSessions(selected = '') {
    clearBook();
    const classroom = el('class').value;
    const current = generation;
    setVisible('class-tools', Boolean(classroom));
    if (!classroom) return;
    const [sessions, exams] = await Promise.all([
      request('/classrooms/' + path(classroom) + '/sessions'),
      request('/exams', { publicApi: true })
    ]);
    if (current !== generation) return;
    options('session', sessions.map((row) => [row.id, row.title]), 'Chọn kỳ chấm', selected);
    options('exam', exams.map((row) => [row.id, row.title]), 'Chọn đề gốc');
    if (selected) await loadBook(selected);
    else status('Chọn kỳ chấm hoặc mở kỳ chấm cho đề đã trộn.');
  }

  function clearBook() {
    book = null;
    setVisible('workspace', false);
    closeScan();
    stopCamera();
    for (const timer of previewTimers.values()) clearTimeout(timer);
    previewTimers.clear();
    el('grid').replaceChildren();
  }

  function close() {
    generation++;
    clearBook();
  }

  function open() {
    close();
    const allowed = ['TEACHER', 'ADMIN'].includes(app.auth.user?.role);
    setVisible('controls', allowed);
    setVisible('class-tools', false);
    if (!allowed) {
      status('Chấm thi dành cho tài khoản giáo viên và quản trị.');
      return;
    }
    status('Đang tải danh sách lớp…');
    return run(() => loadClasses());
  }

  async function loadBook(id) {
    clearBook();
    if (!id) return;
    const current = generation;
    const loaded = await request('/sessions/' + path(id));
    if (current !== generation || el('session').value !== id) return;
    book = loaded;
    setVisible('workspace', true);
    renderGrid();
    renderStatistics(book.statistics);
    status('Kỳ chấm ' + book.title);
  }

  function rowMarkup(student, code, draft = student.submission) {
    const fields = new Map((book.variants[code] || []).map((question) => [
      question.section + '-' + question.section_position, question
    ]));
    return '<td class="p-2 whitespace-nowrap">' + escape(student.student_code) + '</td>' +
      '<th scope="row" class="p-2 text-left whitespace-nowrap">' + escape(student.full_name) + '</th>' +
      '<td class="p-2"><select data-variant class="apple-select min-w-20" aria-label="Mã đề của ' +
      escape(student.full_name) + '">' + Object.keys(book.variants).map((value) =>
        '<option value="' + escape(value) + '"' + (value === code ? ' selected' : '') + '>' +
        escape(value) + '</option>'
      ).join('') + '</select></td>' +
      gridColumns().map(({ key, label }) => {
        const field = fields.get(key);
        if (!field) return '<td class="p-1 text-slate-400">—</td>';
        const size = field.kind === 'SINGLE_CHOICE' ? 1 : field.kind === 'TRUE_FALSE_GROUP' ? 7 : 30;
        const value = draft?.answers?.[field.number];
        return '<td class="p-1"><input class="apple-input w-[4.2rem] text-center" data-answer="' + field.number +
          '" aria-label="' + escape(label + ' · ' + student.full_name) + '" maxlength="' + size +
          '" autocomplete="off" value="' + escape(value) + '"></td>';
      }).join('') +
      '<td data-score class="p-2 whitespace-nowrap font-semibold">' +
      scoreLabel(draft?.result) + '</td>' +
      '<td class="p-2"><button type="button" data-save class="btn-apple-secondary whitespace-nowrap">Lưu bài</button></td>';
  }

  function gridColumns() {
    const columns = new Map();
    for (const questions of Object.values(book.variants)) {
      for (const q of questions) {
        const key = q.section + '-' + q.section_position;
        columns.set(key, { key, sort: q.section * 1000 + q.section_position, label: roman[q.section] + '.' + q.section_position });
      }
    }
    return [...columns.values()].sort((a, b) => a.sort - b.sort);
  }

  function scoreLabel(result) {
    return result ? result.total_score.toLocaleString('vi-VN', { maximumFractionDigits: 4 }) +
      ' · ' + escape(result.rank) : 'Chưa lưu';
  }

  function renderGrid() {
    if (!book.students.length) {
      el('grid').textContent = 'Thêm hoặc nhập học sinh để bắt đầu chấm.';
      return;
    }
    const headings = ['SBD', 'Họ và tên', 'Mã đề', ...gridColumns().map((item) => item.label), 'Tổng điểm', ''];
    el('grid').innerHTML = '<table class="w-full text-xs"><thead><tr>' +
      headings.map((label) => '<th scope="col" class="p-2 text-left whitespace-nowrap">' + label + '</th>').join('') +
      '</tr></thead><tbody>' + book.students.map((student) =>
        '<tr class="border-t border-slate-200" data-student="' + escape(student.id) + '">' +
        rowMarkup(student, student.submission?.variant_code || Object.keys(book.variants)[0]) + '</tr>'
      ).join('') + '</tbody></table>';
  }

  function renderStatistics(stats) {
    const format = (value) => value?.toLocaleString('vi-VN') ?? '—';
    el('stat-summary').textContent = [
      stats.count + ' bài đã lưu', 'Trung bình ' + format(stats.mean),
      'Trung vị ' + format(stats.median), 'Độ lệch chuẩn ' + format(stats.stddev)
    ].join(' · ');
    const maximum = Math.max(1, ...stats.histogram);
    el('histogram').innerHTML = stats.histogram.map((count, index) =>
      '<div class="flex flex-col text-xs text-slate-700"><span>' + (index === 10 ? '10' : index + ' đến dưới ' + (index + 1)) +
      ' · ' + count + '</span><meter class="w-full" min="0" max="' + maximum + '" value="' + count +
      '" aria-label="Số bài trong khoảng điểm"></meter></div>'
    ).join('');
    el('ranks').textContent = Object.entries(stats.ranks).map(([label, count]) =>
      label + ' ' + count + ' (' + (stats.count ? Math.round(100 * count / stats.count) : 0) + '%)'
    ).join(' · ');
    if (!stats.items.length) {
      el('item-statistics').textContent = 'Cần ít nhất 4 bài đã lưu để tính độ khó và độ phân biệt.';
    } else {
      el('item-statistics').innerHTML = '<table class="text-left"><thead><tr>' +
        ['Câu đề gốc', 'Tỷ lệ đạt điểm tối đa', 'Độ phân biệt', 'Hậu kiểm']
          .map((label) => '<th scope="col" class="p-2">' + label + '</th>').join('') +
        '</tr></thead><tbody>' + stats.items.map((item) => '<tr class="border-t border-slate-200">' +
          [item.number, format(item.difficulty * 100) + '%', format(item.discrimination), item.review ? 'Xem lại' : '']
            .map((value) => '<td class="p-2">' + value + '</td>').join('') + '</tr>'
        ).join('') + '</tbody></table>';
    }
  }

  function entry(row) {
    return {
      variant_code: row.querySelector('[data-variant]').value,
      answers: Object.fromEntries([...row.querySelectorAll('[data-answer]')]
        .filter((input) => input.value.trim()).map((input) => [input.dataset.answer, input.value]))
    };
  }

  function preview(row) {
    const id = row.dataset.student;
    clearTimeout(previewTimers.get(id));
    const signature = JSON.stringify(entry(row));
    previewTimers.set(id, setTimeout(async () => {
      previewTimers.delete(id);
      try {
        const score = await request('/sessions/' + path(book.id) + '/preview', {
          method: 'POST', body: JSON.parse(signature)
        });
        if (row.isConnected && signature === JSON.stringify(entry(row))) {
          row.querySelector('[data-score]').textContent = scoreLabel(score) + ' (tạm tính)';
        }
      } catch (error) {
        if (row.isConnected && signature === JSON.stringify(entry(row))) {
          row.querySelector('[data-score]').textContent = 'Kiểm tra ô nhập';
          status(error.message, true);
        }
      }
    }, 280));
  }

  async function save(row, button) {
    const activeBook = book;
    const student = book.students.find((item) => item.id === row.dataset.student);
    const body = { ...entry(row), revision: student.submission?.revision || 0 };
    const controls = [...row.querySelectorAll('input, select, button')];
    controls.forEach((control) => { control.disabled = true; });
    clearTimeout(previewTimers.get(student.id));
    try {
      const saved = await request('/sessions/' + path(book.id) + '/students/' + path(student.id), { method: 'PUT', body });
      if (book !== activeBook) return;
      student.submission = saved;
      row.querySelector('[data-score]').textContent = scoreLabel(saved.result);
      renderStatistics(saved.statistics);
      status('Đã lưu bài của ' + student.full_name + '.');
    } finally {
      controls.forEach((control) => { control.disabled = false; });
      if (button.isConnected) button.focus();
    }
  }

  async function download(url, filename) {
    const address = URL.createObjectURL(await request(url, { raw: true }));
    const anchor = document.createElement('a');
    anchor.href = address;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(address), 1000);
  }

  function closeScan() {
    pendingScan = null;
    setVisible('review', false);
  }

  async function scan(file) {
    const activeBook = book;
    const image = file.name ? file : new File([file], 'phieu.jpg', { type: file.type });
    const staged = await app.uploadDirectly([image], 'omr');
    if (activeBook !== book) return null;
    let result;
    if (staged) {
      const { id, filename } = staged[0];
      result = await request('/scan-omr-direct', {
        method: 'POST', body: { upload_id: id, filename, session_id: activeBook.id }
      });
    } else {
      const body = new FormData();
      body.append('file', image);
      body.append('session_id', activeBook.id);
      result = await request('/scan-omr', { method: 'POST', body });
    }
    return activeBook === book ? result : null;
  }

  function review(result) {
    pendingScan = result;
    el('review-summary').textContent = [
      result.variant_code && 'Mã ' + result.variant_code + ' · ' + result.result.total_score.toLocaleString('vi-VN') + ' điểm tạm tính.',
      ...result.warnings
    ].filter(Boolean).join(' ');
    options('review-student', book.students.map((item) => [item.id, item.student_code + ' · ' + item.full_name]),
      'Chọn học sinh', result.student_id || '');
    el('apply-scan').disabled = !result.variant_code;
    setVisible('review', true);
  }

  function stopCamera() {
    cameraGeneration++;
    lastCameraScan = null;
    clearTimeout(cameraTimer);
    if (stream) stream.getTracks().forEach((track) => track.stop());
    stream = null;
    el('video').srcObject = null;
    setVisible('camera', false);
    el('camera-toggle').textContent = 'Bật camera';
  }

  function beep() {
    if (audio?.state !== 'running') return;
    const sound = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.10;
    sound.frequency.value = 710;
    sound.connect(gain).connect(audio.destination);
    sound.start();
    sound.stop(audio.currentTime + 0.16);
  }

  async function scanCamera(manual = false) {
    const video = el('video');
    if (!stream || !video.videoWidth || pendingScan || cameraBusy) return;
    const current = cameraGeneration;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    cameraBusy = true;
    try {
      const file = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!file || current !== cameraGeneration) return;
      const result = await scan(file);
      if (current === cameraGeneration && result && (manual || result.variant_code)) {
        const signature = JSON.stringify([result.student_code, result.variant_code, result.answers]);
        if (!manual && signature === lastCameraScan) return;
        lastCameraScan = signature;
        review(result);
        if (result.variant_code) beep();
      }
    } catch (error) {
      if (manual && current === cameraGeneration) status(error.message, true);
    } finally {
      cameraBusy = false;
    }
  }

  async function toggleCamera() {
    if (stream) {
      stopCamera();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera cần HTTPS hoặc localhost.');
    const current = ++cameraGeneration;
    if (window.AudioContext) {
      audio ||= new AudioContext();
      audio.resume().catch(() => {});
    }
    const opened = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    });
    if (current !== cameraGeneration) {
      opened.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = opened;
    el('video').srcObject = stream;
    setVisible('camera', true);
    el('camera-toggle').textContent = 'Tắt camera';
    const check = async () => {
      await scanCamera();
      if (current === cameraGeneration) cameraTimer = setTimeout(check, 1500);
    };
    cameraTimer = setTimeout(check, 900);
  }

  function bindForm(name, action) {
    el(name).addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector('button');
      run(async () => {
        button.disabled = true;
        try {
          await action(Object.fromEntries(new FormData(form)), form);
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  function bind() {
    bindForm('new-class', async (body, form) => {
      const current = generation;
      const classroom = await request('/classrooms', { method: 'POST', body });
      if (current !== generation) return;
      form.reset();
      await loadClasses(classroom.id);
    });
    bindForm('student', async (body, form) => {
      const current = generation;
      await request('/classrooms/' + path(el('class').value) + '/students', { method: 'POST', body });
      if (current !== generation) return;
      form.reset();
      if (book) await loadBook(book.id);
      status('Đã lưu học sinh.');
    });
    bindForm('new-session', async (body) => {
      const current = generation;
      body.classroom_id = el('class').value;
      const session = await request('/sessions', { method: 'POST', body });
      if (current === generation) await loadSessions(session.id);
    });
    el('class').addEventListener('change', () => {
      generation++;
      run(() => loadSessions());
    });
    el('session').addEventListener('change', () => {
      generation++;
      run(() => loadBook(el('session').value));
    });
    el('roster').addEventListener('change', () => {
      const file = el('roster').files[0];
      el('roster').value = '';
      if (!file) return;
      run(async () => {
        const current = generation;
        const endpoint = '/classrooms/' + path(el('class').value) + '/import';
        const staged = await app.uploadDirectly([file], 'roster');
        if (current !== generation) return;
        let result;
        if (staged) {
          const { id, filename } = staged[0];
          result = await request(endpoint + '-direct', { method: 'POST', body: { upload_id: id, filename } });
        } else {
          const body = new FormData();
          body.append('file', file);
          result = await request(endpoint, { method: 'POST', body });
        }
        if (current !== generation) return;
        if (book) await loadBook(book.id);
        status('Đã lưu ' + result.saved + ' học sinh.');
      });
    });
    el('grid').addEventListener('change', (event) => {
      if (!event.target.matches('[data-variant]')) return;
      const row = event.target.closest('[data-student]');
      const student = book.students.find((item) => item.id === row.dataset.student);
      const code = event.target.value;
      row.innerHTML = rowMarkup(student, code, student.submission?.variant_code === code ? student.submission : null);
      row.querySelector('[data-variant]').focus();
    });
    el('grid').addEventListener('input', (event) => {
      if (event.target.matches('[data-answer]')) preview(event.target.closest('[data-student]'));
    });
    el('grid').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || !event.target.matches('[data-answer]')) return;
      event.preventDefault();
      const inputs = [...el('grid').querySelectorAll('[data-answer]:enabled')];
      const next = inputs[inputs.indexOf(event.target) + (event.shiftKey ? -1 : 1)];
      next?.focus();
      next?.select();
    });
    el('grid').addEventListener('click', (event) => {
      const button = event.target.closest('[data-save]');
      if (button) run(() => save(button.closest('[data-student]'), button));
    });
    el('refresh').addEventListener('click', () => run(() => loadBook(book.id)));
    for (const format of ['xlsx', 'csv']) {
      el('export-' + format).addEventListener('click', () =>
        run(() => download('/sessions/' + path(book.id) + '/export?format=' + format, 'Bang_diem.' + format)));
    }
    el('sheet').addEventListener('click', () => run(() => download('/omr-sheet', 'Phieu_tra_loi_Quesy.pdf')));
    el('scan').addEventListener('change', () => {
      const file = el('scan').files[0];
      el('scan').value = '';
      if (file) run(async () => {
        const result = await scan(file);
        if (result) review(result);
      });
    });
    el('camera-toggle').addEventListener('click', () => run(toggleCamera));
    el('camera-scan').addEventListener('click', () => run(() => scanCamera(true)));
    el('cancel-scan').addEventListener('click', closeScan);
    el('apply-scan').addEventListener('click', () => {
      const student = book.students.find((item) => item.id === el('review-student').value);
      if (!student) {
        status('Chọn học sinh để đối chiếu phiếu.', true);
        return;
      }
      const row = [...el('grid').querySelectorAll('[data-student]')].find((item) => item.dataset.student === student.id);
      row.innerHTML = rowMarkup(student, pendingScan.variant_code, pendingScan);
      row.scrollIntoView({ block: 'nearest' });
      row.querySelector('[data-answer]')?.focus();
      status('Kiểm tra câu trả lời của ' + student.full_name + ' rồi bấm Lưu bài.');
      closeScan();
    });
    window.addEventListener('pagehide', stopCamera);
  }

  bind();
  return { open, close };
})();
