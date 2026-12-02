(() => {
  const el = (id) => document.getElementById(id);
  const value = (form, key) => form.elements.namedItem(key).value;
  const roles = { ADMIN: 'Quản trị viên', TEACHER: 'Giáo viên', STUDENT: 'Học sinh' };
  const jobStates = {
    PENDING: 'Đang chờ', PROCESSING: 'Đang xử lý', EXTRACTED: 'Đã trích xuất',
    COMPLETED: 'Đã lưu', FAILED: 'Lỗi',
  };
  const actions = {
    'account.change': 'Cập nhật tài khoản', 'taxonomy.create': 'Thêm mục danh mục',
    'account.grant_admin': 'Cấp quyền quản trị',
    'taxonomy.rename': 'Đổi nhãn danh mục', 'service.activate': 'Kích hoạt cấu hình',
    'backup.create': 'Tạo bản sao', 'backup.rehearse': 'Diễn tập khôi phục', 'backup.invalid': 'Bản sao lỗi',
  };
  const parents = {
    strands: [['subject_id', 'subjects', 'Môn học'], ['grade_id', 'grades', 'Khối lớp']],
    topics: [['strand_id', 'strands', 'Mạch kiến thức']],
    lessons: [['topic_id', 'topics', 'Chủ đề']],
    'learning-outcomes': [['lesson_id', 'lessons', 'Bài học']],
    'problem-archetypes': [['learning_outcome_id', 'learning-outcomes', 'Yêu cầu cần đạt']],
  };
  let selectedAccount;
  let walletRequest = 0;
  let selectedEntry;
  let taxonomyRequest = 0;
  let entryRequest = 0;
  let serviceProfiles = {};
  let testedProfile;
  let bound = false;

  async function request(path, method = 'GET', payload) {
    const response = await fetch('/api/v1' + path, {
      method, cache: 'no-store',
      ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      const message = typeof data.detail === 'string' ? data.detail : 'Kiểm tra thông tin đã nhập.';
      throw new Error(message);
    }
    return data;
  }

  function status(message) {
    el('admin-status').textContent = message;
  }

  function button(text, callback) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'btn-apple-secondary';
    node.textContent = text;
    node.addEventListener('click', callback);
    return node;
  }

  function renderTable(id, labels, rows) {
    const host = el(id);
    host.replaceChildren();
    if (!rows.length) {
      host.textContent = 'Không có kết quả.';
      return;
    }
    const table = document.createElement('table');
    table.className = 'w-full text-sm';
    const heading = table.createTHead().insertRow();
    for (const label of labels) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.className = 'p-2 text-left border-b border-slate-200';
      cell.textContent = label;
      heading.append(cell);
    }
    const body = table.createTBody();
    for (const values of rows) {
      const row = body.insertRow();
      for (const item of values) {
        const cell = row.insertCell();
        cell.className = 'p-2 border-b border-slate-100 align-top';
        if (item instanceof Node) cell.append(item);
        else cell.textContent = item ?? '';
      }
    }
    host.append(table);
  }

  function paginator(host, offset, more, loader) {
    const container = el(host);
    if (offset > 0) container.append(button('Trang trước', () => run(null, () => loader(Math.max(offset - 30, 0)))));
    if (more) container.append(button('Trang sau', () => run(null, () => loader(offset + 30))));
  }

  function run(control, action) {
    if (control) control.disabled = true;
    status('Đang xử lý…');
    return Promise.resolve().then(action).then((message) => status(message || '')).catch((error) => {
      status(error.message);
    }).finally(() => { if (control) control.disabled = false; });
  }

  function submit(id, action) {
    el(id).addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      run(event.submitter, () => action(form));
    });
  }

  function chooseAccount(account) {
    const form = el('admin-edit-account');
    selectedAccount = account;
    form.reset();
    form.elements.namedItem('role').value = account.role;
    form.elements.namedItem('state').value = account.is_active ? 'active' : 'locked';
    el('admin-selected-account').textContent = `Chỉnh quyền của ${account.email}`;
    form.hidden = false;
    form.classList.remove('hidden');
    form.classList.add('flex');
  }

  function hideAccountEditor() {
    const form = el('admin-edit-account');
    selectedAccount = null;
    form.reset();
    form.hidden = true;
    form.classList.add('hidden');
    form.classList.remove('flex');
  }

  async function loadAccounts(offset = 0) {
    hideAccountEditor();
    walletRequest++;
    el('admin-wallet-panel').hidden = true;
    const q = value(el('admin-find-account'), 'q');
    const data = await request('/admin/accounts?' + new URLSearchParams({ q, offset }));
    renderTable('admin-accounts', ['Email', 'Họ tên', 'Vai trò', 'Trạng thái', 'Thao tác'],
      data.items.map((row) => {
        const actions = document.createElement('div');
        actions.className = 'flex flex-wrap gap-2';
        actions.append(button('Chỉnh quyền', () => chooseAccount(row)),
          button('Xem ví', () => run(null, () => loadWallet(row))));
        return [row.email, row.full_name, roles[row.role], row.is_active ? 'Hoạt động' : 'Bị khóa', actions];
      }));
    paginator('admin-accounts', offset, data.has_more, loadAccounts);
  }

  async function loadWallet(account, offset = 0) {
    const current = ++walletRequest;
    const query = new URLSearchParams({ offset, limit: 30 });
    const data = await request(`/admin/accounts/${account.id}/wallet?` + query);
    if (current !== walletRequest) return;
    const wallet = window.quesyWallet;
    el('admin-wallet-title').textContent = `Ví của ${account.email}`;
    el('admin-wallet-balance').textContent = `Số dư ${wallet.formatMoney(data.balance_micros / 1_000_000)}`;
    renderTable('admin-wallet-history', ['Thời điểm', 'Giao dịch', 'Số tiền', 'Tổng token'], data.entries.map(wallet.entries));
    paginator('admin-wallet-history', offset, data.has_more, next => loadWallet(account, next));
    const panel = el('admin-wallet-panel');
    panel.hidden = false;
    if (offset === 0) panel.scrollIntoView({ block: 'nearest' });
  }

  async function saveAccount(form) {
    const account = selectedAccount;
    if (!account) return;
    const data = {
      role: value(form, 'role'), is_active: value(form, 'state') === 'active',
      revision: account.revision, reason: value(form, 'reason'), password: value(form, 'password'),
    };
    form.elements.namedItem('password').value = '';
    const updated = await request('/admin/accounts/' + account.id, 'PATCH', data);
    if (account.id === app.auth.user?.id && updated.revision !== account.revision) {
      location.assign('/dashboard');
      return;
    }
    await Promise.all([loadAccounts(), loadAudit()]);
    return 'Đã lưu thay đổi tài khoản.';
  }

  function options(select, rows, placeholder) {
    const items = rows.map(([key, label]) => new Option(label, key));
    select.replaceChildren(...(placeholder === undefined ? [] : [new Option(placeholder, '')]), ...items);
  }

  async function loadTaxonomy() {
    const sequence = ++taxonomyRequest;
    entryRequest++;
    selectedEntry = null;
    const kind = el('admin-taxonomy-kind').value;
    const links = parents[kind] || [];
    el('admin-rename-taxonomy').hidden = true;
    el('admin-rename-taxonomy').classList.add('hidden');
    el('admin-rename-taxonomy').classList.remove('flex');
    const [entries, ...lists] = await Promise.all([
      request('/taxonomy/' + kind), ...links.map(([, route]) => request('/taxonomy/' + route)),
    ]);
    if (taxonomyRequest !== sequence) return;
    options(el('admin-taxonomy-entry'), entries.map((row) => [row.id, `${row.code} · ${row.name || row.description}`]),
      'Chọn mục');
    const controls = links.map(([field, route, title], index) => {
      const label = document.createElement('label');
      const select = document.createElement('select');
      select.required = true;
      select.className = 'apple-select block';
      select.name = field;
      options(select, lists[index].map((row) => [row.id, `${row.code} · ${row.name || row.description}`]), title);
      label.append(title, select);
      return label;
    });
    el('admin-taxonomy-parents').replaceChildren(...controls);
  }

  async function chooseEntry() {
    const sequence = ++entryRequest;
    const kind = el('admin-taxonomy-kind').value;
    const id = el('admin-taxonomy-entry').value;
    const form = el('admin-rename-taxonomy');
    form.hidden = true;
    form.classList.add('hidden');
    form.classList.remove('flex');
    if (!id) return;
    const entry = await request(`/admin/taxonomy/${kind}/${encodeURIComponent(id)}`);
    if (entryRequest !== sequence) return;
    form.reset();
    selectedEntry = { ...entry, id, kind };
    form.elements.namedItem('label').value = entry.label;
    el('admin-taxonomy-impact').textContent = `Số tham chiếu trực tiếp: ${entry.references}.`;
    form.hidden = false;
    form.classList.remove('hidden');
    form.classList.add('flex');
  }

  async function addEntry(form) {
    const kind = el('admin-taxonomy-kind').value;
    const payload = { code: value(form, 'code').trim(), reason: value(form, 'reason').trim() };
    payload[kind === 'learning-outcomes' ? 'description' : 'name'] = value(form, 'label').trim();
    for (const [field] of parents[kind] || []) payload[field] = value(form, field);
    await request('/taxonomy/' + kind, 'POST', payload);
    form.reset();
    await Promise.all([loadTaxonomy(), loadAudit()]);
    return 'Đã thêm mục vào danh mục dùng chung.';
  }

  async function renameEntry(form) {
    const entry = selectedEntry;
    if (!entry) return;
    await request(`/admin/taxonomy/${entry.kind}/${encodeURIComponent(entry.id)}`, 'PATCH', {
      label: value(form, 'label'), expected_label: entry.label, reason: value(form, 'reason'),
    });
    await Promise.all([loadTaxonomy(), loadAudit()]);
    return 'Đã đổi nhãn và ghi nhật ký.';
  }

  const profileName = (key) => key === 'default' ? 'Mặc định' : key;

  function refreshServiceForm() {
    testedProfile = null;
    const form = el('admin-service-form');
    const selected = serviceProfiles[value(form, 'service')];
    if (!selected) return;
    const editable = selected.editable !== false;
    const submitButton = form.querySelector('button:not([type])');
    submitButton.disabled = true;
    submitButton.hidden = !editable;
    el('admin-service-reason').hidden = !editable;
    form.elements.namedItem('reason').disabled = !editable;
    el('admin-service-profile').hidden = !editable;
    el('admin-test-profile').disabled = selected.configured === false;
    options(form.elements.namedItem('profile'), selected.profiles.map((name) => [name, profileName(name)]));
    form.elements.namedItem('profile').value = selected.active;
    if (!editable) {
      el('admin-service-state').textContent = selected.configured
        ? `${selected.provider} · ${selected.model} · Cấu hình từ .env`
        : 'Cấu hình AI chưa đầy đủ trong .env.';
      return;
    }
    el('admin-service-state').textContent = `Đang dùng: ${profileName(selected.active)}. Liền trước: ${profileName(selected.previous)}.`;
  }

  async function loadServices() {
    const data = await request('/admin/services');
    serviceProfiles = Object.fromEntries(data.map((entry) => [entry.service, entry]));
    refreshServiceForm();
  }

  async function testService() {
    const form = el('admin-service-form');
    const service = value(form, 'service');
    const profile = value(form, 'profile');
    if (!profile) return;
    const submitButton = form.querySelector('button:not([type])');
    submitButton.disabled = true;
    testedProfile = null;
    const result = await request(`/admin/services/${service}/test`, 'POST', { profile });
    if (value(form, 'service') !== service || value(form, 'profile') !== profile) return;
    if (!result.proof) return 'Kết nối AI bằng cấu hình .env thành công.';
    testedProfile = { service, profile, proof: result.proof };
    submitButton.disabled = false;
    return 'Mẫu kiểm tra thành công. Bạn có thể kích hoạt cấu hình.';
  }

  async function activateService(form) {
    const tested = testedProfile;
    if (!tested) return;
    testedProfile = null;
    form.querySelector('button:not([type])').disabled = true;
    await request(`/admin/services/${tested.service}`, 'PUT', {
      profile: tested.profile, proof: tested.proof, reason: value(form, 'reason'),
    });
    form.elements.namedItem('reason').value = '';
    await Promise.all([loadServices(), loadAudit()]);
    return 'Đã áp dụng cấu hình.';
  }

  function localTime(value) {
    if (!value) return '';
    const text = /[Z+-]\d{2}:?\d{2}$|Z$/.test(value) ? value : value + 'Z';
    return new Date(text).toLocaleString('vi-VN');
  }

  async function loadJobs(offset = 0) {
    const form = el('admin-filter-jobs');
    const query = new URLSearchParams({ offset });
    if (value(form, 'job').trim()) query.set('job_id', value(form, 'job').trim());
    if (value(form, 'state')) query.set('status', value(form, 'state'));
    const data = await request('/admin/jobs?' + query);
    renderTable('admin-jobs', ['Mã tác vụ', 'Trạng thái', 'Loại tệp', 'Cập nhật'],
      data.items.map((row) => [row.id, jobStates[row.status] || row.status, row.file_type, localTime(row.updated_at)]));
    paginator('admin-jobs', offset, data.has_more, loadJobs);
  }

  async function loadBackups() {
    const rows = await request('/admin/backups');
    const select = el('admin-backup-form').elements.namedItem('backup');
    options(select, rows.map((row) => [row.id,
      `Diễn tập · ${new Date(row.created * 1000).toLocaleString('vi-VN')} · ${row.id.slice(0, 8)}`]),
      'Tạo bản sao mới');
  }

  async function backup(form) {
    const id = value(form, 'backup');
    const payload = { reason: value(form, 'reason'), password: value(form, 'password') };
    form.elements.namedItem('password').value = '';
    const result = await request(id ? `/admin/backups/${id}/rehearse` : '/admin/backups', 'POST', payload);
    form.reset();
    el('admin-backup-result').textContent = id
      ? `Diễn tập thành công: ${result.tables} bảng, ${result.rows} dòng và ${result.files} tệp đã được đối soát.`
      : `Đã tạo bản sao ${result.id} gồm ${result.tables} bảng và ${result.files} tệp.`;
    await Promise.all([loadBackups(), loadAudit()]);
  }

  async function loadAudit(offset = 0) {
    const data = await request('/admin/audit?' + new URLSearchParams({ offset }));
    renderTable('admin-audit', ['Thời điểm', 'Người thực hiện', 'Hành động', 'Đối tượng', 'Lý do'],
      data.items.map((row) => [localTime(row.created_at), row.actor_id, actions[row.action] || row.action, row.target_id, row.details.reason]));
    paginator('admin-audit', offset, data.has_more, loadAudit);
  }

  function bind() {
    submit('admin-find-account', () => loadAccounts());
    submit('admin-edit-account', saveAccount);
    submit('admin-add-taxonomy', addEntry);
    submit('admin-rename-taxonomy', renameEntry);
    el('admin-service-form').addEventListener('submit', (event) => {
      event.preventDefault();
      run(null, () => activateService(event.target));
    });
    submit('admin-filter-jobs', () => loadJobs());
    submit('admin-backup-form', backup);
    el('admin-taxonomy-kind').addEventListener('change', () => run(null, loadTaxonomy));
    el('admin-taxonomy-entry').addEventListener('change', () => run(null, chooseEntry));
    const serviceForm = el('admin-service-form');
    serviceForm.elements.namedItem('service').addEventListener('change', refreshServiceForm);
    serviceForm.elements.namedItem('profile').addEventListener('change', () => {
      testedProfile = null;
      serviceForm.querySelector('button:not([type])').disabled = true;
    });
    el('admin-test-profile').addEventListener('click', (event) => run(event.currentTarget, testService));
    el('admin-reload-audit').addEventListener('click', (event) => run(event.currentTarget, () => loadAudit()));
  }

  window.quesyAdmin = {
    open() {
      if (!bound) {
        bind();
        bound = true;
      }
      return run(null, async () => {
        const results = await Promise.allSettled([
          loadAccounts(), loadTaxonomy(), loadServices(), loadJobs(), loadBackups(), loadAudit(),
        ]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      });
    },
  };
})();
