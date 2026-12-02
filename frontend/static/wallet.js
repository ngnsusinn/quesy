(() => {
  const el = id => document.getElementById(id);
  const formatMoney = new Intl.NumberFormat('vi-VN', {
    style: 'currency', currency: 'VND', maximumFractionDigits: 6,
  }).format;
  const formatNumber = new Intl.NumberFormat('vi-VN').format;
  const formatDate = value => new Date(value).toLocaleString('vi-VN');
  const status = message => { el('wallet-status').textContent = message; };
  const PAGE_SIZE = 20;
  let view = 0;
  let timer;
  let activeTopup;

  async function request(path = '', options) {
    const response = await fetch('/api/v1/wallet' + path, { cache: 'no-store', ...options });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Vui lòng kiểm tra thông tin đã nhập.');
    return data;
  }

  function entries(row) {
    const isUsage = row.kind === 'AI_USAGE';
    const details = row.details;
    return [formatDate(row.created_at), isUsage ? `AI · ${details.model}` : `Nạp tiền · ${details.code}`,
      formatMoney(row.amount_micros / 1_000_000),
      isUsage ? formatNumber(details.total_tokens) : '—'];
  }

  function renderRows(id, rows, empty) {
    const table = el(id);
    table.replaceChildren();
    if (!rows.length) {
      const cell = table.insertRow().insertCell();
      cell.colSpan = 4;
      cell.textContent = empty;
      return;
    }
    for (const values of rows) {
      const row = table.insertRow();
      for (const value of values) {
        const cell = row.insertCell();
        if (typeof value === 'string') cell.textContent = value;
        else cell.append(value);
      }
    }
  }

  function button(text, onClick) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn-apple-secondary';
    control.textContent = text;
    control.addEventListener('click', onClick);
    return control;
  }

  function paginate(id, offset, more, load) {
    const controls = el(id);
    controls.replaceChildren();
    const go = next => load(view, next).catch(error => status(error.message));
    if (offset) controls.append(button('Trang trước', () => go(offset - PAGE_SIZE)));
    if (more) controls.append(button('Trang sau', () => go(offset + PAGE_SIZE)));
  }

  async function loadWallet(currentView, offset = 0) {
    const data = await request(`?offset=${offset}&limit=${PAGE_SIZE}`);
    if (currentView !== view) return;
    el('wallet-balance').textContent = formatMoney(data.balance_micros / 1_000_000);
    el('wallet-rates').textContent = data.vnd_per_million_tokens
      ? `${formatMoney(data.vnd_per_million_tokens)} / 1 triệu token`
      : data.billing_enabled ? 'Bảng giá AI đang được cập nhật.' : 'Thu phí AI chưa được bật.';
    const form = el('wallet-form');
    form.hidden = !data.topup_enabled;
    el('wallet-disabled').hidden = data.topup_enabled;
    form.elements.amount.min = data.min_topup_vnd;
    form.elements.amount.max = data.max_topup_vnd;
    renderRows('wallet-entries', data.entries.map(entries), 'Chưa có giao dịch.');
    paginate('wallet-entries-pages', offset, data.has_more, loadWallet);
  }

  async function loadTopups(currentView, offset = 0) {
    const data = await request(`/topups?offset=${offset}&limit=${PAGE_SIZE}`);
    if (currentView !== view) return;
    const rows = data.items.map(row => [formatDate(row.created_at), row.code, formatMoney(row.amount_vnd),
      row.status === 'PAID' ? 'Đã nhận tiền' : button('Xem QR đang chờ', () => showPayment(row))]);
    renderRows('wallet-orders', rows, 'Chưa có yêu cầu nạp tiền.');
    paginate('wallet-orders-pages', offset, data.has_more, loadTopups);
  }

  function refresh(currentView) {
    return Promise.all([loadWallet(currentView), loadTopups(currentView)]);
  }

  function showPayment(order) {
    activeTopup = order;
    clearTimeout(timer);
    status('Đang chờ chuyển khoản.');
    el('wallet-qr').src = order.qr_url;
    el('wallet-payment-amount').textContent = formatMoney(order.amount_vnd);
    el('wallet-payment-bank').textContent = `${order.bank} · ${order.account_number}`;
    el('wallet-payment-code').textContent = order.code;
    el('wallet-payment').hidden = false;

    async function poll() {
      try {
        const latest = await request('/topups/' + encodeURIComponent(order.code));
        if (activeTopup !== order) return;
        if (latest.status === 'PAID') {
          el('wallet-payment').hidden = true;
          status(`Đã nhận ${formatMoney(latest.amount_vnd)}.`);
          activeTopup = null;
          await refresh(view);
          return;
        }
        status('Đang chờ chuyển khoản.');
      } catch (error) {
        if (activeTopup === order) status('Đang thử kết nối lại để kiểm tra chuyển khoản.');
      }
      if (activeTopup === order) timer = setTimeout(poll, 5000);
    }
    timer = setTimeout(poll, 5000);
  }

  el('wallet-form').addEventListener('submit', async event => {
    event.preventDefault();
    const currentView = view;
    const form = event.currentTarget;
    const control = event.submitter;
    control.disabled = true;
    try {
      const order = await request('/topups', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_vnd: form.elements.amount.valueAsNumber }),
      });
      if (currentView !== view) return;
      form.reset();
      showPayment(order);
      await loadTopups(currentView);
    } catch (error) {
      if (currentView === view) status(error.message);
    } finally {
      control.disabled = false;
    }
  });
  el('wallet-refresh').addEventListener('click', () => refresh(view).catch(error => status(error.message)));

  window.quesyWallet = {
    formatMoney, entries,
    open() {
      status('');
      const currentView = ++view;
      return refresh(currentView).catch(error => { if (currentView === view) status(error.message); });
    },
    close() {
      view++;
      activeTopup = null;
      clearTimeout(timer);
      el('wallet-payment').hidden = true;
    },
  };
})();
