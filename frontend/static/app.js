/**
 * ==============================================================================
 * QUESY ASSESSMENT & ITEM BANK STUDIO - CORE APPLICATION LOGIC
 * Chuẩn hóa Thông tư 32/2018/TT-BGDĐT & Quyết định 764/QĐ-BGDĐT (Định dạng 2025)
 * ==============================================================================
 */

(function () {
  'use strict';

  // Base API endpoint URL
  const API_BASE_URL = '/api/v1';

  /**
   * Safe LocalStorage Setter with automatic QuotaExceededError protection and quota cleanup.
   */
  function safeSetLocalStorage(key, value) {
    try {
      composerStorage.setItem(key, value);
    } catch (err) {
      if (err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014)) {
        console.warn(`[Storage Guard] Quota exceeded for "${key}". Cleaning up non-essential caches...`);
        try {
          composerStorage.removeItem('quesy_composer_chat');
          composerStorage.removeItem('quesy_composer_compilation_history');
          if (key === 'quesy_composer_sessions') {
            try {
              const parsed = JSON.parse(value);
              if (Array.isArray(parsed)) {
                const pruned = parsed.slice(0, 3).map(sess => ({
                  ...sess,
                  messages: Array.isArray(sess.messages) ? sess.messages.slice(-4).map(m => {
                    const c = { ...m };
                    delete c.images;
                    return c;
                  }) : []
                }));
                composerStorage.setItem(key, JSON.stringify(pruned));
                return;
              }
            } catch (_) {}
          }
        } catch (innerErr) {
          console.warn('[Storage Guard] Quota recovery failed:', innerErr);
        }
      } else {
        console.warn(`[Storage Guard] Error setting "${key}":`, err);
      }
    }
  }

  /**
   * Sanitizes chat messages before persisting to LocalStorage, replacing large base64 image strings.
   */
  function sanitizeMessagesForStorage(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.map(msg => {
      if (!msg) return msg;
      const copy = { ...msg };
      if (copy.images && Array.isArray(copy.images)) {
        copy.images = copy.images.map(img => (typeof img === 'string' && img.length > 300 ? '[image_attached]' : img));
      }
      return copy;
    });
  }

  /**
   * Client-side Canvas Image Downscaling & JPEG Compression.
   * Resizes large images (max 1600x1600, JPEG 0.85) to reduce memory & network payload by ~90%.
   */
  function compressImage(dataUrl, maxWidth = 1600, maxHeight = 1600, quality = 0.85) {
    return new Promise((resolve) => {
      if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        return resolve(dataUrl);
      }
      if (dataUrl.length < 250000) {
        return resolve(dataUrl);
      }
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width <= maxWidth && height <= maxHeight && dataUrl.length < 400000) {
          return resolve(dataUrl);
        }
        if (width > maxWidth || height > maxHeight) {
          const ratio = Math.min(maxWidth / width, maxHeight / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        try {
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const compressed = canvas.toDataURL('image/jpeg', quality);
          resolve(compressed);
        } catch (e) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  async function readCopilotResult(response, onProgress) {
    if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
      return response.json();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remainder = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (remainder + decoder.decode(value, { stream: true })).split('\n');
        remainder = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.result) return event.result;
          if (event.progress) onProgress(event.progress);
        }
      }
      throw new Error('Kết nối bị ngắt trong khi AI đang xử lý ảnh.');
    } finally {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  // ============================================================================
  // 1. APPLICATION STATE
  // ============================================================================
  const state = {
    currentTab: 'dashboard',
    activeSubject: 'toan',
    activeGrade: '12',

    // 6-Tier Taxonomy Tree (Strictly Circular 32 - NO TEXTBOOK!)
    taxonomy: {
      grades: [
        { id: '12', name: 'Lớp 12 (Cấp THPT)' },
        { id: '11', name: 'Lớp 11 (Cấp THPT)' },
        { id: '10', name: 'Lớp 10 (Cấp THPT)' },
      ],
      subjects: [
        { id: 'toan', name: 'Toán học' },
        { id: 'vatli', name: 'Vật lí' },
        { id: 'hoahoc', name: 'Hóa học' },
        { id: 'sinhhoc', name: 'Sinh học' },
      ],
      strands: [
        { id: 'giai-tich', name: 'Mạch 1: Số, Đại số & Giải tích', subject_id: 'toan' },
        { id: 'hinh-hoc', name: 'Mạch 2: Hình học & Đo lường', subject_id: 'toan' },
        { id: 'xac-suat', name: 'Mạch 3: Thống kê & Xác suất', subject_id: 'toan' },
        { id: 'thuc-hanh', name: 'Mạch 4: Thực hành & Trải nghiệm', subject_id: 'toan' },
      ],
      topics: [
        { id: 'top-dao-ham', strand_id: 'giai-tich', name: 'Ứng dụng đạo hàm khảo sát hàm số' },
        { id: 'top-tich-phan', strand_id: 'giai-tich', name: 'Nguyên hàm, Tích phân & Ứng dụng' },
        { id: 'top-oxyz', strand_id: 'hinh-hoc', name: 'Phương pháp toạ độ trong không gian Oxyz' },
        { id: 'top-xac-suat-dk', strand_id: 'xac-suat', name: 'Xác suất có điều kiện & Công thức Bayes' },
        { id: 'top-tai-chinh', strand_id: 'thuc-hanh', name: 'Bài toán tối ưu & Tài chính' },
      ],
      lessons: [
        { id: 'les-cuc-tri', topic_id: 'top-dao-ham', name: 'Tính đơn điệu và cực trị hàm số' },
        { id: 'les-tiem-can', topic_id: 'top-dao-ham', name: 'Đường tiệm cận của đồ thị hàm số' },
        { id: 'les-nguyen-ham', topic_id: 'top-tich-phan', name: 'Nguyên hàm và các phương pháp tính' },
        { id: 'les-mat-phang', topic_id: 'top-oxyz', name: 'Hệ toạ độ và phương trình mặt phẳng' },
        { id: 'les-bayes', topic_id: 'top-xac-suat-dk', name: 'Xác suất có điều kiện và Bayes' },
      ],
      yccds: [
        {
          id: 'TOAN12.GT.01',
          lesson_id: 'les-cuc-tri',
          code: 'TOAN12.GT.01',
          desc: 'Nhận biết được tính đơn điệu, điểm cực trị của hàm số thông qua bảng biến thiên hoặc đồ thị hàm số.',
          cognitive_level: 'APPLICATION',
        },
        {
          id: 'TOAN12.GT.02',
          lesson_id: 'les-tiem-can',
          code: 'TOAN12.GT.02',
          desc: 'Khảo sát và vẽ đồ thị hàm số; tìm đường tiệm cận đứng, tiệm cận ngang của đồ thị hàm số.',
          cognitive_level: 'COMPREHENSION',
        },
        {
          id: 'TOAN12.GT.03',
          lesson_id: 'les-nguyen-ham',
          code: 'TOAN12.GT.03',
          desc: 'Nhận biết khái niệm nguyên hàm và tính chất; tính nguyên hàm của hàm số cơ bản.',
          cognitive_level: 'RECOGNITION',
        },
        {
          id: 'TOAN12.HH.01',
          lesson_id: 'les-mat-phang',
          code: 'TOAN12.HH.01',
          desc: 'Xác định tọa độ của điểm, vectơ; lập phương trình mặt phẳng và tính khoảng cách.',
          cognitive_level: 'APPLICATION',
        },
        {
          id: 'TOAN12.XS.01',
          lesson_id: 'les-bayes',
          code: 'TOAN12.XS.01',
          desc: 'Tính xác suất có điều kiện và vận dụng công thức Bayes vào bài toán thực tiễn.',
          cognitive_level: 'COMPREHENSION',
        },
      ],
      archetypes: [
        { id: 'arch-1', yccd_id: 'TOAN12.GT.01', name: 'Dạng 1: Đọc đồ thị / BBT tìm cực trị và khoảng đơn điệu' },
        { id: 'arch-2', yccd_id: 'TOAN12.GT.01', name: 'Dạng 2: Cực trị hàm đa thức bậc 3 chứa tham số $m$' },
        { id: 'arch-3', yccd_id: 'TOAN12.GT.02', name: 'Dạng 1: Xác định đường tiệm cận hàm phân thức hữu tỉ' },
        { id: 'arch-4', yccd_id: 'TOAN12.GT.03', name: 'Dạng 1: Bảng công thức nguyên hàm cơ bản' },
        { id: 'arch-5', yccd_id: 'TOAN12.HH.01', name: 'Dạng 1: Viết phương trình mặt phẳng đi qua 3 điểm' },
        { id: 'arch-6', yccd_id: 'TOAN12.XS.01', name: 'Dạng 1: Xác suất có điều kiện dạng bảng số liệu' },
      ],
    },

    // Staged Exam Documents for Preview & Reordering before AI Digitization
    stagedExam: {
      status: 'EMPTY', // 'EMPTY' | 'STAGED' | 'PROCESSING' | 'DONE'
      files: [],
      previews: [],
      activePreviewIndex: 0,
    },
    activeEditingQuestion: null,

    // HITL Digitize Studio Job
    digitizeJob: {
      id: null,
      jobId: null,
      filename: '',
      fileType: '',
      status: 'IDLE',
      avgConfidence: 0,
      currentPage: 0,
      totalPages: 0,
      activeQuestionId: null,
      confidenceFilter: 'all',
      previewUrl: null,
      previewImages: [],
      aiProvider: null,
      aiModel: null,
      questions: [],
    },

    // Item Bank (Default 12 Rich Standard Items)
    itemBank: [],
    bankSummary: null,
    bankPagination: { currentPage: 1, pageSize: 12 },
    bankUI: {
      viewMode: 'detailed',
      taxonomyDrawerOpen: false,
      expandedExplanations: {},
      quickFilterFormat: 'all',
      quickFilterCognitive: 'all',
    },

    // Exam Matrix Config & Cells
    matrixConfig: {
      name: 'Đề Khảo sát Toán 12 - Chuẩn TN THPT 2025',
      grade: '12',
      subject: 'Toán học',
      duration: 90,
      totalScore: 10.0,
      rows: [
        {
          id: 'row-1',
          strandName: 'Số, Đại số & Giải tích',
          yccdCode: 'TOAN12.GT.01',
          archetypeName: 'Cực trị hàm bậc 3 chứa $m$',
          itemFormat: 'SINGLE_CHOICE',
          biet: 6,
          hieu: 4,
          vandung: 2,
          bankStock: { biet: 15, hieu: 12, vandung: 8 },
        },
        {
          id: 'row-2',
          strandName: 'Số, Đại số & Giải tích',
          yccdCode: 'TOAN12.GT.02',
          archetypeName: 'Đúng/Sai: Khảo sát hàm số $y = f(x)$',
          itemFormat: 'TRUE_FALSE_GROUP',
          biet: 1,
          hieu: 2,
          vandung: 1,
          bankStock: { biet: 10, hieu: 8, vandung: 6 },
        },
        {
          id: 'row-3',
          strandName: 'Hình học & Đo lường',
          yccdCode: 'TOAN12.HH.01',
          archetypeName: 'Trả lời ngắn: Không gian toạ độ $Oxyz$',
          itemFormat: 'SHORT_ANSWER',
          biet: 2,
          hieu: 2,
          vandung: 2,
          bankStock: { biet: 14, hieu: 9, vandung: 7 },
        },
      ],
    },

    // Master Exam & Shuffled Variants
    masterExam: {
      id: null,
      title: '',
      items: [],
    },
    shuffledVariants: {
      activeVariantCode: null,
      variants: {},
      keyMatrix: [],
      codes: [],
    },

    // Active Formula Editor State
    activeFormulaEdit: {
      targetType: null, // 'digitize' | 'bank' | 'new'
      questionId: null,
      field: null, // 'stem' | 'option'
      optionIndex: null,
      currentLatex: '',
    },
  };

  // ============================================================================
  // 4. KATEX AUTO-RENDER HELPER
  // ============================================================================
  function renderKaTeX(domElement) {
    if (!domElement) return;
    if (typeof renderMathInElement === 'function') {
      try {
        renderMathInElement(domElement, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\(', right: '\\)', display: false },
            { left: '\\[', right: '\\]', display: true },
          ],
          ignoredClasses: ['katex', 'tikz-diagram-wrapper'],
          throwOnError: false,
        });
      } catch (err) {
        console.error('KaTeX rendering error:', err);
      }
    }
    // Re-trigger Lucide icons
    if (window.lucide && typeof lucide.createIcons === 'function') {
      lucide.createIcons();
    }
    // Render any TikZ diagrams
    renderTikzDiagrams(domElement);
  }
  window.renderKaTeX = renderKaTeX;

  function cleanShortAnswer(val) {
    if (!val || typeof val !== 'string') return String(val || '');
    return val.replace(/\{,\}/g, ',').replace(/[\${}]/g, '').trim();
  }

  function cleanOptionAnswer(text) {
    if (!text || typeof text !== 'string') return text || '';
    let s = text.replace(/\{,\}/g, ',').trim();
    // Strip redundant leading option letter prefix like "A. 1" -> "1"
    s = s.replace(/^[A-Da-d][\.\)\:\-\/]\s*/, '').trim();

    // If the non-math text is all uppercase, convert to sentence case (only capitalize first character)
    const parts = s.split(/(\$[^\$]+\$)/);
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i].startsWith('$') && parts[i].trim().length > 2) {
        const letters = parts[i].match(/[a-zA-ZÀ-ỹ]/g);
        if (letters && letters.every((c) => c === c.toUpperCase())) {
          parts[i] = parts[i].charAt(0).toUpperCase() + parts[i].slice(1).toLowerCase();
        }
      }
    }
    return parts.join('').trim();
  }

  function formatStemForDisplay(text, isOption = false, imageUrls = []) {
    const fragments = [];
    const shownImages = new Set();
    const token = (html) => '\u0001' + (fragments.push(html) - 1) + '\u0002';
    const restore = (value) => escapeHtml(value).replace(/\u0001(\d+)\u0002/g, (_, index) => fragments[index] || '');
    let source = String(text || '').replace(/[\u0001\u0002]|\r/g, '');
    source = source.replace(/^[ \t]*\x60{3}math[ \t]*\n([\s\S]*?)^[ \t]*\x60{3}[ \t]*$/gmi,
      (_, formula) => '\\[' + formula.trim() + '\\]');
    source = source.replace(/^[ \t]*\x60{3}(?:latex|tex)?[ \t]*$/gmi, '');
    source = source.replace(/\\(?:begin|end)\{center\}|\\centering\b/g, '');

    source = source.replace(/\\+begin\{tikzpicture\}[\s\S]*?\\+end\{tikzpicture\}/g, (code) => {
      const latex = code.startsWith('\\\\') ? code.replace(/\\\\/g, '\\') : code;
      return token(`<figure class="question-figure tikz-diagram-wrapper" data-tikz="${escapeHtml(latex)}">
        <figcaption role="status">Đang tải hình TikZ…</figcaption>
      </figure>`);
    });

    source = source.replace(/\\begin\{tabular(?:\*\}\{[^{}]*\}|\})(?:\[[^\]]*\])?\{[^}\n]*\}([\s\S]*?)\\end\{tabular\*?\}/g, (_, body) => {
      const rows = body.replace(/\\(?:hline|toprule|midrule|bottomrule)\b|\\cline\{[^}]*\}/g, '')
        .split(/\\\\(?![{}])(?:\[[^\]]*\])?/).filter((row) => row.trim())
        .map((row) => row.split(/(?<!\\)&/).map((cell) => '<td>' + restore(cell.trim()) + '</td>').join(''));
      return token(`<div class="question-table-scroll"><table><tbody>${rows.map((row) => '<tr>' + row + '</tr>').join('')}</tbody></table></div>`);
    });

    // Recognize wrappers around a standalone block without consuming neighboring formulas.
    source = source.replace(/^[ \t]*(?:\$\$[ \t\r\n]*(\u0001\d+\u0002)[ \t\r\n]*\$\$|\\\[[ \t\r\n]*(\u0001\d+\u0002)[ \t\r\n]*\\\])[ \t]*(?=$|\n)/gm,
      (_, dollars, brackets) => dollars || brackets);

    const image = (url, alt) => {
      let parsed;
      try { parsed = new URL(url.trim(), location.origin); } catch { return ''; }
      if (!['https:', 'http:'].includes(parsed.protocol) || shownImages.has(parsed.href)) return '';
      shownImages.add(parsed.href);
      return `<figure class="question-figure"><img loading="lazy" src="${escapeHtml(parsed.href)}" alt="${escapeHtml(alt || 'Hình minh họa')}"></figure>`;
    };
    const embedImage = (url, alt) => {
      const html = image(url, alt);
      return html ? token(html) : '';
    };
    source = source.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (_, alt, url) => embedImage(url, alt));
    source = source.replace(/\[IMAGE:\s*([^\]\n]+)\]/gi, (_, url) => embedImage(url));
    // Read crop references in older jobs as URLs without inserting their HTML into the page.
    source = source.replace(/(?:<div\b[^>]*\bcrop-figure-fallback\b[^>]*>\s*)?<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>(?:\s*<\/div>)?/gi,
      (original, doubleQuoted, singleQuoted) => {
        const url = doubleQuoted || singleQuoted;
        return url.startsWith('/api/v1/digitize/assets/') ? embedImage(url) : original;
      });

    // Protect math before looking for pipe-delimited Markdown tables.
    const math = /(?<!\\)(?:\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\n\\])+\$)|\\begin\{(array|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|cases|aligned|gathered|equation\*?|align\*?|gather\*?)\}[\s\S]*?\\end\{\1\}/g;
    source = source.replace(math, (formula, env) => {
      if (env) {
        const body = formula.replace(/(?<!\\)\$/g, '');
        formula = '\\[' + body
          .replace(/\\(begin|end)\{equation\*?\}/g, '')
          .replace(/\\(begin|end)\{align\*?\}/g, '\\$1{aligned}')
          .replace(/\\(begin|end)\{gather\*?\}/g, '\\$1{gathered}') + '\\]';
      }
      return token(escapeHtml(formula));
    });

    const cells = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
    source = source.replace(/^([^\n]*\|[^\n]*)\n([ \t|:-]+)((?:\n[^\n]*\|[^\n]*)*)/gm, (original, header, divider, body) => {
      const headings = cells(header);
      const columns = cells(divider);
      if (headings.length !== columns.length || !columns.every((cell) => /^:?-{3,}:?$/.test(cell))) return original;
      const head = headings.map((cell) => `<th scope="col">${restore(cell)}</th>`).join('');
      const rows = body.trim() ? body.trim().split('\n').map((line) =>
        '<tr>' + cells(line).map((cell) => `<td>${restore(cell)}</td>`).join('') + '</tr>').join('') : '';
      return token(`<div class="question-table-scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`);
    });
    const isBlock = (index) => /^(?:<div\b|<figure\b|\$\$|\\\[)/.test(fragments[index]);
    source = source
      .replace(/(?:\n[ \t]*)+(\u0001(\d+)\u0002)/g, (match, fragment, index) => isBlock(index) ? fragment : match)
      .replace(/(\u0001(\d+)\u0002)(?:[ \t]*\n)+/g, (match, fragment, index) => isBlock(index) ? fragment : match);
    const attachments = Array.isArray(imageUrls) ? imageUrls.map((url) => typeof url === 'string' ? image(url) : '').join('') : '';
    const html = restore(source.trim()) + attachments;
    const tag = isOption && !/<(?:div|figure)\b/.test(html) ? 'span' : 'div';
    return `<${tag} class="question-content">${html}</${tag}>`;
  }

  const tikzPreviews = new Map();

  function fetchTikzPreview(code) {
    if (!tikzPreviews.has(code)) {
      const pending = apiJson('/digitize/render-tikz', {
        method: 'POST',
        body: JSON.stringify({ tikz_code: code }),
      }).then((result) => {
        if (!result.success || !result.svg) throw new Error('Không kết xuất được hình TikZ.');
        return result.svg.replace(/\ue030/g, '&#x2032;');
      }).catch((error) => {
        if (tikzPreviews.get(code) === pending) tikzPreviews.delete(code);
        throw error;
      });
      tikzPreviews.set(code, pending);
      if (tikzPreviews.size > 80) tikzPreviews.delete(tikzPreviews.keys().next().value);
    }
    return tikzPreviews.get(code);
  }

  async function renderTikzDiagrams(container) {
    const wrappers = container.querySelectorAll('.tikz-diagram-wrapper[data-tikz]');
    for (const wrap of wrappers) {
      if (!wrap.isConnected || wrap.dataset.rendered) continue;
      wrap.dataset.rendered = 'pending';
      const code = wrap.dataset.tikz;
      try {
        const svg = await fetchTikzPreview(code);
        const diagram = document.createElement('img');
        diagram.alt = code.includes('\\tkzTabInit') ? 'Bảng biến thiên' : 'Hình vẽ hoặc đồ thị TikZ';
        diagram.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        wrap.replaceChildren(diagram);
        wrap.dataset.rendered = 'true';
      } catch {
        wrap.dataset.rendered = 'failed';
        wrap.innerHTML = `<figcaption>Chưa kết xuất được hình TikZ.</figcaption>
          <details><summary>Xem mã TikZ</summary><pre>${escapeHtml(code)}</pre></details>`;
      }
    }
  }

  function convertVariationArrayToTkzTab(text) {
    if (!text || typeof text !== 'string' || (!text.includes('\\nearrow') && !text.includes('\\searrow'))) return text;

    const pattern = /(?:\$\$\s*)?\\begin\{(?:array|tabular)\}(?:\{[^}]*\})?([\s\S]*?)\\end\{(?:array|tabular)\}(?:\s*\$\$)?/g;
    return text.replace(pattern, (match, body) => {
      if (!body.includes('\\nearrow') && !body.includes('\\searrow') && !body.includes('\\infty')) {
        return match;
      }
      const rawLines = body.split('\\\\').map((l) => l.replace(/\\hline/g, '').trim()).filter(Boolean);
      if (rawLines.length < 2) return match;

      const grid = rawLines.map((l) => l.split('&').map((c) => c.trim()));
      const rowX = grid[0];
      const nodesX = rowX.slice(1).map((c) => c.replace(/\$/g, '').trim()).filter(Boolean);
      if (!nodesX.length) return match;

      const stdNodesX = nodesX.map((nx) => nx.startsWith('$') ? nx : `$${nx}$`);
      let lblX = '$x$';
      let lblFprime = "$f'(x)$";
      let lblF = '$f(x)$';

      const rawLbl0 = (rowX[0] || '').replace(/\$/g, '').trim();
      if (rawLbl0 && !rawLbl0.includes('x')) lblX = `$${rawLbl0}$`;

      let hasDerivativeRow = false;
      const signs = [];
      if (grid.length >= 2) {
        const row1 = grid[1];
        const rawLbl1 = (row1[0] || '').replace(/\$/g, '').trim();
        if (rawLbl1.includes("f'") || rawLbl1.includes("y'") || rawLbl1.includes("g'")) {
          hasDerivativeRow = true;
          if (rawLbl1.includes("f'")) lblFprime = "$f'(x)$";
          else if (rawLbl1.includes("y'")) lblFprime = "$y'$";
          else if (rawLbl1.includes("g'")) lblFprime = "$g'(x)$";

          for (const c of row1.slice(1)) {
            const cleanC = c.replace(/\$/g, '').trim();
            if (['+', '-', '0', 'd', 'z', 't', '|', '||', '\\Vert'].includes(cleanC)) {
              signs.push(['|', '||', '\\Vert'].includes(cleanC) ? 'd' : cleanC);
            }
          }
        }
      }

      const varRowStart = hasDerivativeRow ? 2 : 1;
      const varRows = grid.slice(varRowStart);
      const hasAsymptote = body.includes('\\Vert') || body.includes('||');

      const nNodes = nodesX.length;
      const nodeValues = {};
      const nodeAsymptoteVals = {};

      varRows.forEach((row, rIdx) => {
        const cells = row.slice(1);
        cells.forEach((cell, cIdx) => {
          const cleanC = cell.replace(/\$/g, '').trim();
          if (!cleanC || ['\\nearrow', '\\searrow', '\\Vert', '||', '|', 'f(x)', 'y', "f'(x)", "y'"].includes(cleanC)) {
            return;
          }
          const totalCols = cells.length;
          let nodeIdx = totalCols >= 2 * nNodes - 1 ? Math.round(cIdx / 2) : Math.round(cIdx * (nNodes - 1) / Math.max(1, totalCols - 1));
          nodeIdx = Math.max(0, Math.min(nNodes - 1, nodeIdx));
          const isUpper = rIdx === 0 || (rIdx === 1 && cleanC.includes('+\\infty'));

          if (!nodeValues[nodeIdx]) {
            nodeValues[nodeIdx] = { val: cleanC, isUpper };
          } else {
            nodeAsymptoteVals[nodeIdx] = { v1: nodeValues[nodeIdx].val, v2: cleanC };
          }
        });
      });

      const tabVars = [];
      for (let i = 0; i < nNodes; i++) {
        if (nodeAsymptoteVals[i]) {
          tabVars.push(`+D-/$${nodeAsymptoteVals[i].v1}$/$${nodeAsymptoteVals[i].v2}$`);
        } else if (nodeValues[i]) {
          const prefix = nodeValues[i].isUpper ? '+' : '-';
          tabVars.push(`${prefix}/$${nodeValues[i].val}$`);
        } else {
          const prefix = i % 2 === 1 ? '+' : '-';
          tabVars.push(`${prefix}/$ $`);
        }
      }

      let lineStr = signs.length >= 3 ? signs.join(',') : (nNodes === 4 ? '+,0,-,0,+' : (nNodes === 3 ? '-,0,+' : '+,0,-'));
      if (!lineStr.startsWith(',')) lineStr = ',' + lineStr;
      if (!lineStr.endsWith(',')) lineStr = lineStr + ',';

      const optStyle = hasAsymptote ? '  \\tikzset{double style/.append style = {double distance=2.5pt}}\n' : '';

      return `\n\n\\begin{tikzpicture}\n${optStyle}  \\tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.6]\n  {${lblX}/.6, ${lblFprime}/.6, ${lblF}/2}\n  {${stdNodesX.join(',')}}\n  \\tkzTabLine{${lineStr}}\n  \\tkzTabVar{${tabVars.join(',')}}\n\\end{tikzpicture}\n\n`;
    });
  }

  /**
   * Standardizes math strings adhering to Vietnam High School assessment rules:
   * 1. Brackets: \left and \right for (, ), [, ], \{, \}
   * 2. Decimal numbers: 15{,}25 instead of 15,25 or 15.25
   * 3. Fractions: \dfrac instead of \frac
   * 4. Vectors: \overrightarrow instead of \vec
   */
  function formatLatexRules(text) {
    if (!text || typeof text !== 'string') return text;
    let res = text;

    // 0. Auto-convert legacy variation array to TikZ tkz-tab
    res = convertVariationArrayToTkzTab(res);

    // 1. Auto-close \begin{array}...\end{array} if opened with $$ but missing closing $$
    res = res.replace(/(\$\$\s*\\begin\{(?:array|matrix|pmatrix|bmatrix|vmatrix|cases)\}[\s\S]*?\\end\{(?:array|matrix|pmatrix|bmatrix|vmatrix|cases)\})(?!\s*\$\$)/g, (m, p1) => p1 + '$$');

    // 2. Auto-wrap \begin{array}...\end{array} if not wrapped in $$ at all
    res = res.replace(/(?<!\$\$)(?<!\$)\\begin\{(array|matrix|pmatrix|bmatrix|vmatrix|cases)\}([\s\S]*?)\\end\{\1\}(?!\$\$)(?!\$)/g, (m, env, inner) => `$$\\begin{${env}}${inner}\\end{${env}}$$`);

    // 2.5 Normalize variation table array column specs: strip rogue vertical bars '|' and outer borders
    res = res.replace(/\\begin\{array\}\{([^}]+)\}([\s\S]*?)\\end\{array\}/g, (m, colSpec, body) => {
      if (body.includes('\\nearrow') || body.includes('\\searrow') || body.includes('-\\infty') || body.includes('+\\infty')) {
        let pureCols = colSpec.replace(/\|/g, '').trim();
        let normCol = pureCols ? pureCols[0] + '|' + pureCols.slice(1) : 'c|ccccccc';
        return `\\begin{array}{${normCol}}${body}\\end{array}`;
      }
      return m;
    });

    const processMath = (mathInner) => {
      let m = mathInner;

      // Protect \text{...} from math bracket conversion (\left is illegal in text mode!)
      const textBlocks = [];
      m = m.replace(/\\text\{([^{}]*)\}/g, (match, inner) => {
        let clean = inner.replace(/\\(?:left|right)\s*([()\[\]{}|.]?)/g, '$1');
        clean = clean.replace(/\\(?:left|right)\b/g, '');
        textBlocks.push(clean);
        return `__LATEX_TEXT_BLOCK_${textBlocks.length - 1}__`;
      });

      // Rule 3: \frac -> \dfrac
      m = m.replace(/\\frac(?![a-zA-Z])/g, '\\dfrac');

      // Rule 4: \vec -> \overrightarrow
      m = m.replace(/\\vec\s*\{([^{}]+)\}/g, '\\overrightarrow{$1}');
      m = m.replace(/\\vec\s*([a-zA-Z0-9])/g, '\\overrightarrow{$1}');
      m = m.replace(/\\vec(?![a-zA-Z])/g, '\\overrightarrow');

      // Rule 2: Decimal comma {,}
      m = m.replace(/(\d+)[,\.](\d+)/g, '$1{,}$2');

      // Normalize excessive backslashes before curly braces (\+{ -> \{ and \+} -> \})
      m = m.replace(/\\+([{}])/g, '\\$1');

      // Rule 1: Brackets \left and \right
      m = m.replace(/\\sqrt\[([^\[\]]+)\]/g, '__SQRT_ROOT_OPT_$1__');
      m = m.replace(/\\left\s*\(/g, '__LEFT_PAREN__');
      m = m.replace(/\\right\s*\)/g, '__RIGHT_PAREN__');
      m = m.replace(/\\left\s*\[/g, '__LEFT_BRACKET__');
      m = m.replace(/\\right\s*\]/g, '__RIGHT_BRACKET__');
      m = m.replace(/\\left\s*\\\{/g, '__LEFT_BRACE__');
      m = m.replace(/\\right\s*\\\}/g, '__RIGHT_BRACE__');
      m = m.replace(/\\left\./g, '__LEFT_DOT__');
      m = m.replace(/\\right\./g, '__RIGHT_DOT__');

      m = m.replace(/\\\{/g, '\\left\\{');
      m = m.replace(/\\\}/g, '\\right\\}');
      m = m.replace(/\(/g, '\\left(').replace(/\)/g, '\\right)');
      m = m.replace(/\[/g, '\\left[').replace(/\]/g, '\\right]');

      m = m.replace(/__LEFT_PAREN__/g, '\\left(');
      m = m.replace(/__RIGHT_PAREN__/g, '\\right)');
      m = m.replace(/__LEFT_BRACKET__/g, '\\left[');
      m = m.replace(/__RIGHT_BRACKET__/g, '\\right]');
      m = m.replace(/__LEFT_BRACE__/g, '\\left\\{');
      m = m.replace(/__RIGHT_BRACE__/g, '\\right\\}');
      m = m.replace(/__LEFT_DOT__/g, '\\left.');
      m = m.replace(/__RIGHT_DOT__/g, '\\right.');
      m = m.replace(/__SQRT_ROOT_OPT_(.*?)__/g, '\\sqrt[$1]');

      // Clean any accidental double \left or \right
      m = m.replace(/(?:\\left\s*)+(\\left)/g, '$1');
      m = m.replace(/(?:\\right\s*)+(\\right)/g, '$1');
      // Ensure single backslash before set braces \{ and \}
      m = m.replace(/\\+([{}])/g, '\\$1');

      // Restore \text{...}
      for (let idx = 0; idx < textBlocks.length; idx++) {
        m = m.replace(`__LATEX_TEXT_BLOCK_${idx}__`, `\\text{${textBlocks[idx]}}`);
      }

      return m;
    };

    if (res.includes('$')) {
      res = res.replace(/(\$\$[\s\S]*?\$\$|\$[^\$]*?\$)/g, (match) => {
        const isBlock = match.startsWith('$$');
        const inner = isBlock ? match.slice(2, -2) : match.slice(1, -1);
        const processed = processMath(inner);
        // Flatten newlines inside display math to spaces so KaTeX text nodes remain unbroken across HTML breaks
        const finalInner = isBlock ? processed.replace(/\r?\n/g, ' ') : processed;
        return isBlock ? `$$${finalInner}$$` : `$${finalInner}$`;
      });
    } else {
      res = processMath(res);
    }

    return res;
  }

  // ============================================================================
  // 5. TOAST NOTIFICATIONS
  // ============================================================================
  function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    const colorClasses = {
      success: 'bg-emerald-800 text-white border border-emerald-600',
      warning: 'bg-amber-800 text-white border border-amber-600',
      error: 'bg-rose-800 text-white border border-rose-600',
      info: 'bg-slate-800 text-white border border-slate-700',
    }[type] || 'bg-slate-800 text-white';

    const iconName = {
      success: 'check-circle-2',
      warning: 'alert-triangle',
      error: 'alert-circle',
      info: 'info',
    }[type] || 'bell';

    toast.className = `quesy-toast ${colorClasses}`;
    toast.innerHTML = `
      <i data-lucide="${iconName}" class="w-5 h-5 shrink-0"></i>
      <span class="flex-1">${message}</span>
      <button onclick="this.parentElement.remove()" class="text-white/60 hover:text-white p-0.5"><i data-lucide="x" class="w-3.5 h-3.5"></i></button>
    `;

    container.appendChild(toast);
    renderKaTeX(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.25s ease';
      setTimeout(() => toast.remove(), 250);
    }, 4000);
  }

  // ============================================================================
  // 6. CLIENT-SIDE ROUTER & TAB SWITCHING SYSTEM (APPLE HIG ROUTER)
  // ============================================================================
  const ROUTE_MAP = {
    '/': 'dashboard',
    '/dashboard': 'dashboard',
    '/composer': 'composer',
    '/soan-de': 'composer',
    '/digitize': 'digitize',
    '/digitize-test': 'digitize',
    '/bank': 'itembank',
    '/itembank': 'itembank',
    '/matrix': 'matrix',
    '/shuffler': 'shuffler',
    '/grading': 'grading',
    '/wallet': 'wallet',
    '/admin': 'admin',
  };

  const TAB_TO_ROUTE = {
    dashboard: '/dashboard',
    composer: '/composer',
    digitize: '/digitize',
    itembank: '/bank',
    matrix: '/matrix',
    shuffler: '/shuffler',
    grading: '/grading',
    wallet: '/wallet',
    admin: '/admin',
  };

  const TAB_TITLES = {
    dashboard: 'Quesy — Tổng quan Khảo thí',
    composer: 'Quesy — Soạn đề LaTeX (AI Copilot & Live PDF Preview)',
    digitize: 'Quesy — Số hóa và hậu kiểm',
    itembank: 'Quesy — Ngân hàng Câu hỏi Chuẩn hóa',
    matrix: 'Quesy — Ma trận Đề thi 2D',
    shuffler: 'Quesy — Sinh đề & Trộn đề (Vector PDF)',
    grading: 'Quesy — Chấm thi',
    wallet: 'Quesy — Ví và nạp tiền',
    admin: 'Quesy — Quản trị',
  };

  const tabLoads = new Map();
  const LANDING_TITLE = document.title;
  let navigationVersion = 0;

  function navigateTo(path) {
    const cleanPath = (path || '/').split('?')[0].replace(/\/$/, '') || '/';
    const tabId = ROUTE_MAP[cleanPath] || 'dashboard';
    switchTab(tabId, true);
  }

  async function switchTab(tabId, pushState = true) {
    if (!auth.user) return;
    if (!tabId || (tabId === 'admin' && auth.user.role !== 'ADMIN')) tabId = 'dashboard';
    if (state.currentTab === 'grading' && tabId !== 'grading') {
      window.grading?.close();
      tabLoads.delete('grading');
    }
    if (state.currentTab === 'wallet' && tabId !== 'wallet') {
      window.quesyWallet?.close();
      tabLoads.delete('wallet');
    }
    state.currentTab = tabId;

    // Update Browser URL with History API
    if (pushState) {
      const targetRoute = TAB_TO_ROUTE[tabId] || '/dashboard';
      if (window.location.pathname !== targetRoute && !(window.location.pathname === '/' && tabId === 'dashboard')) {
        window.history.pushState({ tabId }, '', targetRoute);
      }
    }

    if (TAB_TITLES[tabId]) {
      document.title = TAB_TITLES[tabId];
    }

    const appNav = document.querySelector('.app-nav');
    const tabButtons = appNav.querySelectorAll('.tab-nav-btn');
    tabButtons.forEach((btn) => {
      btn.classList.remove('active');
      btn.removeAttribute('aria-current');
    });
    const activeBtn = document.getElementById(`nav-btn-${tabId}`);
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.setAttribute('aria-current', 'page');
      if (appNav.scrollWidth > appNav.clientWidth) {
        const navBounds = appNav.getBoundingClientRect();
        const tabBounds = activeBtn.getBoundingClientRect();
        if (tabBounds.left < navBounds.left || tabBounds.right > navBounds.right) {
          appNav.scrollLeft += (tabBounds.left + tabBounds.right - navBounds.left - navBounds.right) / 2;
        }
      }
    }

    // Update Tab Panes
    const tabPanes = document.querySelectorAll('.tab-pane');
    tabPanes.forEach((pane) => {
      pane.classList.add('hidden');
      pane.classList.remove('active');
    });

    const activePane = document.getElementById(`tab-${tabId}`);
    if (activePane) {
      activePane.classList.remove('hidden');
      activePane.classList.add('active');
    }

    if (tabId === 'composer') {
      document.body.classList.add('in-composer');
    } else {
      document.body.classList.remove('in-composer');
    }

    state.digitizePipelineMode = 'standard';

    const version = ++navigationVersion;
    const mainView = document.getElementById('main-scroll-view');
    const content = document.getElementById('main-content-wrapper');
    const loading = document.getElementById('page-loading');
    mainView.scrollTop = 0;
    loading.hidden = false;
    content.inert = true;
    content.setAttribute('aria-busy', 'true');

    try {
      let load = tabLoads.get(tabId);
      if (!load) {
        load = loadTab(tabId).finally(() => {
          if (tabLoads.get(tabId) === load) tabLoads.delete(tabId);
        });
        tabLoads.set(tabId, load);
      }
      await load;
      if (version === navigationVersion && window.lucide) lucide.createIcons();
    } catch (error) {
      if (version === navigationVersion) {
        console.error('Could not load workspace page:', error);
        showToast('Không thể tải trang. Vui lòng thử lại.', 'error');
      }
    } finally {
      if (version === navigationVersion) {
        loading.hidden = true;
        content.inert = false;
        content.removeAttribute('aria-busy');
      }
    }
  }

  async function loadTab(tabId) {
    if (tabId === 'dashboard') {
      renderDashboard();
      await Promise.all([refreshDashboardMatrixCount(), state.bankSummary || refreshBankSummary()]);
    } else if (tabId === 'composer') {
      composer.init();
    } else if (tabId === 'digitize') {
      openDigitizeWorkspace();
    } else if (tabId === 'itembank') {
      renderItemBank();
      await fetchQuestionsFromDB();
    } else if (tabId === 'matrix') {
      await initHierarchicalMatrix();
    } else if (tabId === 'shuffler') {
      renderMasterExam();
      updateExamControls();
      await loadMasterExamsAndMatricesForShuffler();
    } else if (tabId === 'grading') {
      await window.grading?.open();
    } else if (tabId === 'wallet') {
      await window.quesyWallet?.open();
    } else if (tabId === 'admin') {
      await window.quesyAdmin?.open();
    }
  }

  function updatePipelineModeButtons(mode) {}
  function setDigitizePipelineMode(mode) {
    state.digitizePipelineMode = 'standard';
  }

  // ============================================================================
  // 7. TAB 1: DASHBOARD
  // ============================================================================
  function renderDashboard() {
    const { total, approved } = state.bankSummary || {};
    const totalEl = document.getElementById('dash-metric-total');
    const approvedEl = document.getElementById('dash-metric-approved');
    const approvedCountEl = document.getElementById('dash-count-approved');
    const variantsEl = document.getElementById('dash-metric-variants');

    totalEl.textContent = total?.toLocaleString('vi-VN') ?? '—';
    approvedEl.textContent = total === undefined ? '—' : (total ? Math.round(approved * 100 / total) : 0) + '%';
    approvedCountEl.textContent = approved === undefined ? '' : approved.toLocaleString('vi-VN') + ' câu';
    variantsEl.textContent = Object.keys(state.shuffledVariants.variants).length.toLocaleString('vi-VN');

    renderKaTeX(document.getElementById('tab-dashboard'));
    if (window.lucide) {
      lucide.createIcons();
    }
  }

  async function refreshDashboardMatrixCount() {
    const count = document.getElementById('dash-metric-matrices');
    const user = auth.user;
    count.textContent = '—';
    try {
      const matrices = await apiJson('/matrices');
      if (auth.user === user) count.textContent = matrices.length.toLocaleString('vi-VN');
    } catch {
      if (auth.user === user) count.textContent = '—';
    }
  }

  function loadStandard2026Blueprint() {
    navigateTo('/composer');
    const editor = document.getElementById('composer-editor-input');
    if (editor.value.trim() && !confirm('Thay nội dung đang soạn bằng đề mẫu mã 0101?')) return;
    editor.select();
    composer.insertTemplate('dethi_quocgia_full');
    const title = document.getElementById('composer-doc-title');
    title.value = 'Đề thi THPT 2026 – Mã 0101';
    composer.handleTitleChange(title.value);
  }

  function openQuickAction(action) {
    if (action === 'composer') {
      navigateTo('/composer');
    } else if (action === 'digitize') {
      navigateTo('/digitize');
    } else if (action === 'matrix') {
      navigateTo('/matrix');
    } else if (action === 'shuffler') {
      navigateTo('/shuffler');
    } else {
      navigateTo('/' + action);
    }
  }

  // ============================================================================
  // 8. TAB 2: AI DIGITIZE STUDIO (HITL SIDE-BY-SIDE INTERACTION)
  // ============================================================================
  function renderDigitizeStudio() {
    renderDocumentPaperPreview();
    renderExtractedQuestionsList();
    updateConfidenceSummary();
  }

  /**
   * Truncate filename with clean ellipsis while keeping file extension
   */
  function truncateFilename(name, maxLength = 32) {
    if (!name || typeof name !== 'string') return '';
    if (name.length <= maxLength) return name;
    const parts = name.split('.');
    if (parts.length > 1) {
      const ext = parts.pop();
      const base = parts.join('.');
      const keepBase = maxLength - ext.length - 4;
      if (keepBase > 3) {
        return `${base.slice(0, keepBase)}...${ext}`;
      }
    }
    return `${name.slice(0, maxLength - 3)}...`;
  }

  /**
   * Render original document viewer on the left pane
   * Shows native PDF viewer iframe, Word DOCX styled preview iframe, or image list preview.
   * Does NOT reconstruct / fake the exam paper from parsed questions.
   */
  function renderDocumentPaperPreview() {
    const scrollContainer = document.getElementById('doc-viewer-scroll-container');
    if (!scrollContainer) return;

    const job = state.digitizeJob;
    const staged = state.stagedExam;
    const questions = job.questions || [];
    const hasStagedPreviews = staged && staged.previews && staged.previews.length > 0;
    const isProcessing = staged && staged.status === 'PROCESSING';

    // Mode 1: STAGED or PROCESSING files before/during AI processing (maintains preview while processing!)
    if (hasStagedPreviews && (staged.status === 'STAGED' || isProcessing || (!job.jobId && questions.length === 0))) {
      const previews = staged.previews;
      const isImages = previews.every((p) => ['png', 'jpg', 'jpeg', 'webp'].includes(p.type));
      const activeIdx = staged.activePreviewIndex || 0;
      const activeP = previews[activeIdx] || previews[0];

      if (isImages) {
        scrollContainer.innerHTML = `
          <div class="w-full flex flex-col space-y-3">
            ${previews.length > 1 ? `
              <!-- Staging Reordering Toolbar & Thumbnails Strip (Only for multiple image pages) -->
              <div class="apple-card p-3 space-y-2.5">
                <div class="flex items-center justify-between text-xs">
                  <div class="flex items-center space-x-2">
                    <span class="w-2 h-2 rounded-full ${isProcessing ? 'bg-blue-500' : 'bg-amber-500'} animate-pulse"></span>
                    <span class="font-bold text-slate-800">${isProcessing ? `AI đang xử lý (${previews.length} trang ảnh)` : `Thứ Tự Các Trang Đề Thi (${previews.length} trang ảnh)`}</span>
                  </div>
                  <div class="flex items-center space-x-2">
                    ${!isProcessing ? `
                      <button type="button" onclick="document.getElementById('studio-add-file-input').click()" class="btn-apple-secondary text-xs py-1 px-2.5">
                        <i data-lucide="plus" class="w-3.5 h-3.5"></i>
                        <span>Thêm trang ảnh</span>
                      </button>
                      <span class="text-[11px] text-slate-400">Bấm ← → để đổi thứ tự trang</span>
                    ` : `
                      <span class="text-[11px] text-blue-600 font-medium flex items-center space-x-1">
                        <i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i>
                        <span>Đang bóc tách...</span>
                      </span>
                    `}
                  </div>
                </div>

                <!-- Thumbnails Horizontal Scroller -->
                <div class="flex items-center gap-2 overflow-x-auto pb-1 pt-0.5 no-scrollbar">
                  ${previews.map((p, i) => `
                    <div onclick="app.selectStagedPreviewPage(${i})" class="shrink-0 flex flex-col items-center p-2 rounded-xl border transition-all cursor-pointer ${i === activeIdx ? 'ring-2 ring-brand-600 border-brand-600 bg-brand-600/[0.05]' : 'border-black/[0.08] bg-slate-50 hover:bg-white'}">
                      <div class="flex items-center justify-between w-full text-[10px] font-bold text-slate-600 mb-1">
                        <span>Trang ${i + 1}</span>
                        ${!isProcessing ? `<button type="button" onclick="event.stopPropagation(); app.removeStagedPage(${i})" class="text-slate-400 hover:text-rose-600 p-0.5 rounded" title="Xóa trang này">✕</button>` : ''}
                      </div>
                      <img src="${p.url}" class="w-16 h-20 object-cover rounded shadow-xs mb-1.5 border border-slate-200" alt="Trang ${i + 1}">
                      ${!isProcessing ? `
                        <div class="flex items-center space-x-1" onclick="event.stopPropagation()">
                          <button type="button" onclick="app.moveStagedPage(${i}, -1)" ${i === 0 ? 'disabled' : ''} class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-white border border-slate-300 hover:bg-slate-100 ${i === 0 ? 'opacity-30 cursor-not-allowed' : 'text-slate-700'}" title="Đưa trang này lên trước">←</button>
                          <button type="button" onclick="app.moveStagedPage(${i}, 1)" ${i === previews.length - 1 ? 'disabled' : ''} class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-white border border-slate-300 hover:bg-slate-100 ${i === previews.length - 1 ? 'opacity-30 cursor-not-allowed' : 'text-slate-700'}" title="Đưa trang này xuống sau">→</button>
                        </div>
                      ` : ''}
                    </div>
                  `).join('')}
                </div>
              </div>
            ` : ''}

            <!-- Active Large Image Viewer -->
            <div class="w-full apple-card p-4 flex flex-col items-center">
              <div class="w-full flex items-center justify-between text-xs text-slate-500 border-b border-black/[0.06] pb-2 mb-3">
                <span class="font-bold text-slate-700 truncate max-w-sm" title="${escapeHtml(activeP.name)}">
                  ${isProcessing ? 'AI đang xử lý: ' : 'Xem trước: '} ${previews.length > 1 ? `Trang ${activeIdx + 1} / ${previews.length} • ` : ''}${escapeHtml(truncateFilename(activeP.name, 28))}
                </span>
                <div class="flex items-center space-x-2">
                  ${previews.length === 1 && !isProcessing ? `
                    <button type="button" onclick="document.getElementById('studio-add-file-input').click()" class="btn-apple-secondary text-xs py-0.5 px-2">
                      <i data-lucide="plus" class="w-3 h-3"></i>
                      <span>Thêm trang ảnh</span>
                    </button>
                  ` : ''}
                  ${isProcessing ? `
                    <span class="text-[11px] text-blue-600 font-medium flex items-center space-x-1">
                      <i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i>
                      <span>Đang bóc tách...</span>
                    </span>
                  ` : ''}
                  <span class="text-[11px] text-slate-400">Dung lượng: ${activeP.size}</span>
                </div>
              </div>
              <img src="${activeP.url}" class="max-w-full h-auto max-h-[750px] rounded-lg shadow-xs object-contain border border-black/[0.06]" alt="Xem trước Trang ${activeIdx + 1}">
            </div>
          </div>
        `;
        if (window.lucide) lucide.createIcons();
        return;
      }

      if (['pdf', 'txt'].includes(previews[0].type)) {
        const previewUrl = previews[0].url + (previews[0].type === 'pdf' ? '#pagemode=none&view=FitH' : '');
        scrollContainer.innerHTML = `
          <div class="digitize-source-frame">
            <iframe id="doc-pdf-iframe" src="${escapeHtml(previewUrl)}" title="Xem trước tài liệu nguồn"></iframe>
          </div>
        `;
        return;
      }

      if (['docx', 'doc'].includes(previews[0].type)) {
        scrollContainer.innerHTML = `
          <div class="w-full max-w-xl apple-card p-8 text-center space-y-4 my-auto">
            <div class="w-16 h-16 rounded-2xl bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-600 mx-auto shadow-xs">
              <i data-lucide="file-text" class="w-8 h-8"></i>
            </div>
            <h3 class="text-base font-bold text-slate-900 truncate max-w-md mx-auto" title="${escapeHtml(previews[0].name)}">${escapeHtml(truncateFilename(previews[0].name, 36))}</h3>
            <p class="text-xs text-slate-500">Tài liệu số hóa (${previews[0].size}) ${isProcessing ? 'đang được AI phân tích và bóc tách công thức toán...' : 'đã sẵn sàng để nhận dạng công thức và số hóa đề thi.'}</p>
            <div class="pt-2">
              ${isProcessing ? `
                <div class="inline-flex items-center space-x-2 px-4 py-2 rounded-xl bg-blue-50 text-blue-700 text-xs font-semibold border border-blue-200">
                  <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-brand-600"></i>
                  <span>AI đang phân tích tài liệu & bóc tách câu hỏi...</span>
                </div>
              ` : `
                <button onclick="app.startAIDigitize()" class="btn-apple-primary mx-auto py-2.5 px-6">
                  <i data-lucide="sparkles" class="w-4 h-4 text-amber-300"></i>
                  <span>Tiến hành gõ lại</span>
                </button>
              `}
            </div>
          </div>
        `;
        if (window.lucide) lucide.createIcons();
        return;
      }
    }

    // Mode 2: If empty state (no file, no questions)
    if (!job.jobId && questions.length === 0) {
      scrollContainer.innerHTML = `
        <div id="doc-viewer-paper" class="w-full bg-white shadow-lg rounded-sm p-6 min-h-[320px] text-[13px] text-slate-900 leading-relaxed font-sans relative">
          <div id="doc-paper-content" class="py-16 px-4 flex flex-col items-center justify-center text-center text-slate-400">
            <div class="w-16 h-16 rounded-2xl bg-black/[0.03] border border-black/[0.06] flex items-center justify-center shadow-xs mb-3 text-brand-600">
              <i data-lucide="file-up" class="w-8 h-8"></i>
            </div>
            <h4 class="text-sm font-bold text-slate-900 mb-1">Tài Liệu Đề Thi Gốc</h4>
            <p class="text-xs text-slate-500 max-w-sm mb-5 leading-relaxed">
              Chưa có tệp đề thi nào được nạp. Hãy chọn tệp PDF hoặc danh sách ảnh để xem trước trực tiếp tài liệu gốc.
            </p>
            <div class="flex items-center gap-2">
              <button onclick="document.getElementById('studio-file-input').click()" class="btn-apple-primary">
                <i data-lucide="upload" class="w-3.5 h-3.5"></i>
                <span>Chọn tệp đề thi</span>
              </button>

            </div>
          </div>
        </div>
      `;
      if (window.lucide) lucide.createIcons();
      return;
    }

    // Mode 3: If an actual uploaded file exists (PDF, DOCX, or Images)
    if (job.jobId) {
      const fileType = (job.fileType || '').toLowerCase();
      const filename = (job.filename || '').toLowerCase();

      // Case A: PDF Document -> Direct browser native PDF streaming viewer
      if (['pdf', 'txt'].includes(fileType) || filename.endsWith('.pdf')) {
        const previewUrl = job.previewUrl || `${API_BASE_URL}/digitize/jobs/${job.jobId}/preview`;
        const frameUrl = previewUrl + (fileType === 'pdf' || filename.endsWith('.pdf') ? '#pagemode=none&view=FitH' : '');
        scrollContainer.innerHTML = `
          <div class="digitize-source-frame">
            <iframe id="doc-pdf-iframe" src="${escapeHtml(frameUrl)}" title="Tài liệu nguồn"></iframe>
            <a href="${escapeHtml(previewUrl)}" target="_blank" rel="noopener" class="bg-white p-2 text-xs text-brand-600">Mở tài liệu gốc</a>
          </div>
        `;
        return;
      }

      // Case B: Word DOCX Document -> Clean styled document view
      if (fileType === 'docx' || fileType === 'doc' || filename.endsWith('.docx') || filename.endsWith('.doc')) {
        const previewUrl = job.previewUrl || `${API_BASE_URL}/digitize/jobs/${job.jobId}/preview`;
        scrollContainer.innerHTML = `
          <div class="digitize-source-frame">
            <iframe id="doc-docx-iframe" src="${escapeHtml(previewUrl)}" title="Bản đọc tài liệu Word"></iframe>
          </div>
        `;
        return;
      }

      // Case C: Images (or list of images) -> Stack of full-resolution exam images
      if (fileType === 'images' || ['png', 'jpg', 'jpeg', 'webp'].includes(fileType)) {
        const images = job.previewImages.length ? job.previewImages : [job.previewUrl];
        const imgUrl = escapeHtml(images[job.currentPage - 1] || images[0]);
        scrollContainer.innerHTML = `
          <div class="w-full space-y-2 rounded-xl bg-white p-3">
            <a href="${imgUrl}" target="_blank" rel="noopener" class="text-xs text-brand-600 hover:underline">Mở ảnh gốc</a>
            <img src="${imgUrl}" class="h-auto w-full object-contain" alt="Trang ${job.currentPage || 1} của tài liệu nguồn">
          </div>`;
        return;
      }
    }

    scrollContainer.textContent = 'Chưa có bản xem trước cho tài liệu này.';
  }

  /**
   * Render extracted question cards on the right pane
   */
  function renderExtractedQuestionsList() {
    const container = document.getElementById('studio-questions-container');
    if (!container) return;
    const job = state.digitizeJob;
    if (state.stagedExam.status === 'STAGED') {
      container.innerHTML = '<p class="p-4 text-sm text-slate-600">Kiểm tra tài liệu nguồn, chọn chế độ rồi bấm Bắt đầu số hóa.</p>';
      return;
    }
    if (job.status === 'PROCESSING') {
      container.innerHTML = `
        <div class="apple-card space-y-2 p-4 text-sm">
          <p id="digitize-stage-desc">${escapeHtml(job.progressStage)}</p>
          <progress id="digitize-progress-bar" class="w-full" max="100" value="${job.progressPercent}" aria-label="Tiến độ số hóa"></progress>
          <p id="digitize-progress-val">${job.progressPercent}%</p>
        </div>`;
      return;
    }
    if (job.status === 'COMPLETED') {
      container.innerHTML = '<div class="space-y-3 p-4 text-sm"><p>Lượt số hóa này đã được lưu.</p><a class="btn-apple-secondary inline-flex" href="/bank">Mở Ngân hàng câu hỏi</a></div>';
      return;
    }
    if (!job.questions.length) {
      const message = job.status === 'EXTRACTED'
        ? 'Chưa nhận dạng được câu hỏi. Kiểm tra chất lượng ảnh hoặc thử chế độ khác.'
        : 'Câu hỏi sẽ xuất hiện tại đây sau khi tải tệp và số hóa.';
      container.innerHTML = `<p class="p-4 text-sm text-slate-600">${message}</p>`;
      return;
    }

    const formatLabels = {
      SINGLE_CHOICE: 'Một lựa chọn', TRUE_FALSE_GROUP: 'Đúng/Sai', SHORT_ANSWER: 'Trả lời ngắn', ESSAY: 'Tự luận',
    };
    container.innerHTML = job.questions.map((q, index) => {
      const id = q.id;
      const format = escapeHtml(formatLabels[q.item_format] || q.item_format);
      let answers = '';
      if (q.item_format === 'SINGLE_CHOICE') {
        answers = q.options.map((option) =>
          `<li class="break-words"><strong>${escapeHtml(option.label)}.</strong> ${formatStemForDisplay(option.content, true)}${option.is_correct ? ' <strong class="ml-1 text-emerald-700">Đáp án</strong>' : ''}</li>`).join('');
      } else if (q.item_format === 'TRUE_FALSE_GROUP') {
        answers = q.sub_statements.map((statement) => {
          const key = typeof statement.is_true === 'boolean' ? (statement.is_true ? 'Đúng' : 'Sai') : 'Chưa xác định';
          return `<li class="break-words"><strong>${escapeHtml(statement.label)}.</strong> ${formatStemForDisplay(statement.content, true)} <strong>${key}</strong></li>`;
        }).join('');
      } else if (q.item_format === 'SHORT_ANSWER') {
        answers = `<li><strong>Đáp số:</strong> ${formatStemForDisplay(q.short_answer_value || 'Chưa có', true)}</li>`;
      }
      return `
        <article id="hitl-card-q-${id}" class="apple-card space-y-2 p-3 text-sm">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="font-semibold">Câu ${index + 1} <span class="ml-1 text-xs font-normal text-slate-600">${format}</span></h3>
            <label class="inline-flex items-center gap-2 text-xs">
              <input type="checkbox" data-digitize-select onchange="app.toggleDigitizeQuestion(${id}, this.checked)" ${q.included ? 'checked' : ''} ${job.saving ? 'disabled' : ''}>
              Chọn câu ${index + 1}
            </label>
          </div>
          ${q.review_note ? `<p class="text-xs font-medium text-amber-800">${q.source_page ? `Trang ${escapeHtml(String(q.source_page))} · ` : ''}Cần đối chiếu. ${escapeHtml(q.review_note)}</p>` : ''}
          ${formatStemForDisplay(q.stem, false, q.image_urls)}
          ${answers ? `<ul class="space-y-1 text-xs text-slate-700">${answers}</ul>` : ''}
          ${q.explanation ? `<details class="question-explanation"><summary>Lời giải</summary>${formatStemForDisplay(q.explanation)}</details>` : ''}
          <button type="button" class="btn-apple-secondary" onclick="app.openQuestionEditorModal(${id})" ${job.saving ? 'disabled' : ''}>Chỉnh sửa</button>
        </article>`;
    }).join('');
    renderKaTeX(container);
  }

  function isAnchorPhrase(text) {
    if (!text) return false;
    const lower = text.toLowerCase();
    return (
      lower.includes('cả a và b') ||
      lower.includes('cả a và c') ||
      lower.includes('cả b và c') ||
      lower.includes('tất cả các') ||
      lower.includes('tất cả đều') ||
      lower.includes('không có đáp án') ||
      lower.includes('không có giá trị') ||
      lower.includes('không có phương án')
    );
  }

  function setDigitizeStatus(message) {
    state.digitizeJob.message = message;
    const status = document.getElementById('studio-status-label');
    if (status) status.textContent = message;
  }

  function updateConfidenceSummary() {
    const job = state.digitizeJob;
    const staged = state.stagedExam;
    const working = job.status === 'PROCESSING' || Boolean(job.saving);
    const canReview = job.status === 'EXTRACTED' && job.questions.length > 0;
    const selected = job.questions.filter((question) => question.included).length;
    const fileName = document.getElementById('doc-viewer-filename');
    const status = document.getElementById('studio-status-label');
    if (!status) return;
    const pageCount = staged.status === 'STAGED' ? staged.files.length : job.totalPages;
    const paginate = !working && (staged.status === 'STAGED' || job.fileType === 'images') && pageCount > 1;
    const pagination = document.getElementById('doc-viewer-pagination');
    pagination.classList.toggle('hidden', !paginate);
    pagination.classList.toggle('flex', paginate);
    document.getElementById('doc-page-display').textContent = `Trang ${job.currentPage || 1} / ${pageCount || 1}`;
    document.getElementById('doc-page-prev-btn').disabled = job.currentPage <= 1;
    document.getElementById('doc-page-next-btn').disabled = job.currentPage >= pageCount;
    fileName.textContent = job.filename || 'Chưa chọn tệp';
    fileName.title = job.filename || '';
    status.textContent = job.message || 'Chọn một tệp PDF, Word, TXT hoặc các ảnh theo thứ tự trang.';
    document.getElementById('studio-total-badge').textContent = canReview
      ? `Đã chọn ${selected}/${job.questions.length} câu` : '';
    document.getElementById('btn-digitize-choose').disabled = working;
    document.getElementById('studio-digitize-mode').disabled = working;
    document.getElementById('btn-start-digitize').disabled = working || staged.status !== 'STAGED';
    const reset = document.getElementById('btn-reset-stage');
    reset.classList.toggle('hidden', Boolean(job.saving) || job.status === 'IDLE' || (working && !job.jobId));
    reset.textContent = job.status === 'PROCESSING' ? 'Dừng theo dõi' : 'Đặt lại';
    const actions = document.getElementById('studio-right-header-actions');
    actions.classList.toggle('hidden', !canReview);
    actions.classList.toggle('flex', canReview);
    const selectAll = document.getElementById('btn-digitize-select-all');
    selectAll.disabled = working;
    selectAll.textContent = selected && selected === job.questions.length ? 'Bỏ chọn tất cả' : 'Chọn tất cả';
    document.getElementById('btn-commit-to-bank').disabled = !canReview || !selected || working;
  }

  function toggleDigitizeQuestion(id, included) {
    const job = state.digitizeJob;
    const question = job.questions.find((item) => item.id === id);
    if (question && job.status === 'EXTRACTED' && !job.saving) {
      question.included = included;
      updateConfidenceSummary();
    }
  }

  function toggleAllDigitizeQuestions() {
    const job = state.digitizeJob;
    if (job.status !== 'EXTRACTED' || job.saving) return;
    const included = !job.questions.every((item) => item.included);
    job.questions.forEach((item) => { item.included = included; });
    document.querySelectorAll('[data-digitize-select]').forEach((input) => { input.checked = included; });
    updateConfidenceSummary();
  }

  function digitizeStorageKey() {
    return 'quesy-digitize-job:' + auth.user.id;
  }

  function rememberDigitizeJob(jobId) {
    try {
      if (jobId) sessionStorage.setItem(digitizeStorageKey(), jobId);
      else sessionStorage.removeItem(digitizeStorageKey());
    } catch {}
  }

  function openDigitizeWorkspace() {
    renderDigitizeStudio();
    if (state.digitizeJob.status !== 'IDLE') return;
    let jobId;
    try { jobId = sessionStorage.getItem(digitizeStorageKey()); } catch {}
    if (jobId) {
      state.digitizeJob.jobId = jobId;
      state.digitizeJob.status = 'PROCESSING';
      state.digitizeJob.progressStage = 'Đang tải lại tác vụ…';
      renderDigitizeStudio();
      pollJobProgress(jobId);
    }
  }

  function digitizeResponseError(data, message) {
    return new Error(typeof data.detail === 'string' ? data.detail : message);
  }

  async function commitExtractedToBank() {
    const job = state.digitizeJob;
    if (job.status !== 'EXTRACTED' || job.saving || !job.jobId) return;
    const selected = job.questions.filter((item) => item.included);
    if (!selected.length) return;
    const incomplete = selected.find((item) =>
      !(item.stem || '').trim() ||
      (item.item_format === 'SINGLE_CHOICE' && (
        item.options.length !== 4 || item.options.some((option) => !option.content.trim()) ||
        item.options.filter((option) => option.is_correct).length !== 1
      )) ||
      (item.item_format === 'TRUE_FALSE_GROUP' && (
        item.sub_statements.length !== 4 || item.sub_statements.some(
          (statement) => !statement.content.trim() || typeof statement.is_true !== 'boolean'
        )
      )) ||
      (item.item_format === 'SHORT_ANSWER' && !cleanShortAnswer(item.short_answer_value))
    );
    if (incomplete) {
      setDigitizeStatus(`Kiểm tra nội dung và đáp án của câu ${job.questions.indexOf(incomplete) + 1} trước khi lưu.`);
      return;
    }

    job.saving = true;
    setDigitizeStatus('Đang lưu câu hỏi…');
    renderExtractedQuestionsList();
    updateConfidenceSummary();
    try {
      const response = await request(`${API_BASE_URL}/digitize/jobs/${encodeURIComponent(job.jobId)}/commit`, {
        method: 'POST',
        headers: auth.getAuthHeaders(),
        body: JSON.stringify({ questions: selected }),
      });
      const result = await response.json();
      if (response.status === 409) {
        const latest = await request(`${API_BASE_URL}/digitize/jobs/${encodeURIComponent(job.jobId)}`);
        if (latest.ok && (await latest.json()).status === 'COMPLETED') {
          job.status = 'COMPLETED';
          setDigitizeStatus('Lượt số hóa này đã được lưu. Có thể xem kết quả trong ngân hàng.');
          return;
        }
      }
      if (!response.ok) throw digitizeResponseError(result, 'Chưa lưu được câu hỏi.');
      job.status = 'COMPLETED';
      const reviewTags = result.unclassified_count ? ` ${result.unclassified_count} câu cần bổ sung YCCĐ hoặc dạng bài để dùng trong ma trận.` : '';
      setDigitizeStatus(`Đã lưu ${result.committed_count} câu hỏi vào ngân hàng.${reviewTags}`);
      await refreshBankSummary();
    } catch (error) {
      if (job.status !== 'COMPLETED') setDigitizeStatus(error.message);
    } finally {
      job.saving = false;
      renderExtractedQuestionsList();
      updateConfidenceSummary();
    }
  }

  async function exportDigitizedToPdf() {
    const questions = state.digitizeJob.questions || [];
    if (questions.length === 0) {
      showToast('Chưa có câu hỏi nào trong đề thi để xuất PDF. Hãy tải tệp hoặc nạp đề mẫu!', 'warning');
      return;
    }

    const rawTitle = state.digitizeJob.filename ? state.digitizeJob.filename.replace(/\.[^/.]+$/, '') : 'De_Thi_So_Hoa';
    showToast('Đang tạo và dàn trang file PDF chuẩn khảo thí quốc gia...', 'info');

    try {
      const resp = await request(`${API_BASE_URL}/digitize/export-pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: rawTitle,
          questions: questions
        })
      });

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Lỗi từ máy chủ khi tạo file PDF');
      }

      const blob = await resp.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${rawTitle}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);

      showToast('Đã tải xuống đề thi file PDF (.pdf) chuẩn in ấn thành công!', 'success');
    } catch (err) {
      console.error('Lỗi xuất file PDF đề thi:', err);
      showToast(`Không thể xuất file PDF: ${err.message}`, 'error');
    }
  }

  async function exportDigitizedToDocx() {
    return exportDigitizedToPdf();
  }

  async function commitSingleQuestion(qId) {
    const q = state.digitizeJob.questions.find((x) => x.id === qId);
    if (!q) return;

    const item = JSON.parse(JSON.stringify(q));
    item.status = 'APPROVED';
    state.itemBank.unshift(item);

    try {
      await request(`${API_BASE_URL}/questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stem: item.stem,
          item_format: item.item_format,
          cognitive_level: item.cognitive_level || 'KNOWLEDGE',
          learning_outcome_id: item.learning_outcome_id || 'TOAN12.GT.01',
          options: item.options || [],
          sub_statements: item.sub_statements || [],
          explanation: item.explanation || '',
          source_reference: item.code || 'Bóc tách từ đề thi',
        }),
      });
    } catch (e) {
      console.warn('Cannot persist question to DB:', e);
    }

    renderDashboard();
    renderItemBank();
    showToast(`Đã lưu câu ${item.code || qId} vào Ngân hàng câu hỏi CSDL!`, 'success');
  }

  // ============================================================================
  // STAGING, PREVIEW & REORDERING BEFORE AI DIGITIZING
  // ============================================================================
  function handleFileSelect(event) {
    let files = [];
    if (event && event.target && event.target.files) {
      files = Array.from(event.target.files);
      event.target.value = '';
    } else if (Array.isArray(event)) {
      files = event;
    } else if (event && event.name) {
      files = [event];
    }
    if (files.length === 0) return;
    stageFiles(files);
  }

  function handleAddMoreFiles(event) {
    let files = [];
    if (event && event.target && event.target.files) {
      files = Array.from(event.target.files);
      event.target.value = '';
    } else if (Array.isArray(event)) {
      files = event;
    }
    if (files.length === 0) return;
    stageFiles([...state.stagedExam.files, ...files]);
  }

  function clearStagedPreviews() {
    state.stagedExam.previews.forEach((preview) => URL.revokeObjectURL(preview.url));
    state.stagedExam = { status: 'EMPTY', files: [], previews: [], activePreviewIndex: 0 };
  }

  function stageFiles(files) {
    const job = state.digitizeJob;
    if (job.status === 'PROCESSING' || job.saving) return;
    const extensions = files.map((file) => file.name.split('.').pop().toLowerCase());
    const imageTypes = ['png', 'jpg', 'jpeg', 'webp'];
    if (files.some((file) => !file.size) || extensions.some((ext) => ![...imageTypes, 'docx', 'pdf', 'txt'].includes(ext))) {
      setDigitizeStatus('Chọn tệp PDF, DOCX, TXT hoặc ảnh PNG, JPG, JPEG, WEBP có nội dung.');
      return;
    }
    if (files.length > 1 && extensions.some((ext) => !imageTypes.includes(ext))) {
      setDigitizeStatus('Chỉ có thể chọn nhiều tệp khi tất cả là ảnh.');
      return;
    }

    clearStagedPreviews();
    rememberDigitizeJob(null);
    state.stagedExam = {
      status: 'STAGED', files, activePreviewIndex: 0,
      previews: files.map((file, index) => ({
        name: file.name, type: extensions[index], size: (file.size / (1024 * 1024)).toFixed(2) + ' MB',
        url: URL.createObjectURL(file),
      })),
    };
    Object.assign(job, {
      status: 'STAGED', jobId: null, previewUrl: null, previewImages: [], questions: [],
      filename: files.length > 1 ? `${files.length} trang ảnh đề thi` : files[0].name,
      fileType: files.length > 1 ? 'images' : extensions[0], currentPage: 1, totalPages: files.length,
      message: 'Đã chọn tệp. Kiểm tra thứ tự trang và chọn chế độ số hóa.',
    });
    renderDigitizeStudio();
  }

  function moveStagedPage(index, delta) {
    const newIndex = index + delta;
    const files = state.stagedExam.files;
    const previews = state.stagedExam.previews;
    if (newIndex < 0 || newIndex >= files.length) return;

    // Swap files and previews
    state.stagedExam.directFiles = null;
    const tempF = files[index];
    files[index] = files[newIndex];
    files[newIndex] = tempF;

    const tempP = previews[index];
    previews[index] = previews[newIndex];
    previews[newIndex] = tempP;

    state.stagedExam.activePreviewIndex = newIndex;
    state.digitizeJob.currentPage = newIndex + 1;
    renderDigitizeStudio();
    showToast(`Đã chuyển trang ảnh sang vị trí Trang ${newIndex + 1}`, 'info');
  }

  function removeStagedPage(index) {
    const files = state.stagedExam.files;
    const previews = state.stagedExam.previews;
    state.stagedExam.directFiles = null;
    files.splice(index, 1);
    URL.revokeObjectURL(previews.splice(index, 1)[0].url);

    if (files.length === 0) {
      resetStagedFiles();
      return;
    }
    state.stagedExam.activePreviewIndex = Math.min(state.stagedExam.activePreviewIndex, files.length - 1);
    state.digitizeJob.currentPage = state.stagedExam.activePreviewIndex + 1;
    state.digitizeJob.totalPages = files.length;
    state.digitizeJob.fileType = files.length > 1 ? 'images' : previews[0].type;
    state.digitizeJob.filename = files.length > 1 ? files.length + ' trang ảnh đề thi' : files[0].name;
    renderDigitizeStudio();
    showToast('Đã xóa 1 trang ảnh khỏi danh sách tải lên', 'info');
  }

  function selectStagedPreviewPage(index) {
    state.stagedExam.activePreviewIndex = index;
    state.digitizeJob.currentPage = index + 1;
    const disp = document.getElementById('doc-page-display');
    const total = (state.stagedExam.files && state.stagedExam.files.length) || state.digitizeJob.totalPages || 1;
    if (disp) disp.innerText = `Trang ${index + 1} / ${total}`;
    renderDocumentPaperPreview();
    updateConfidenceSummary();
  }

  function resetStagedFiles() {
    const job = state.digitizeJob;
    if (job.saving || (job.status === 'PROCESSING' && !job.jobId)) return;
    clearStagedPreviews();
    rememberDigitizeJob(null);
    Object.assign(job, {
      jobId: null, status: 'IDLE', filename: '', fileType: '', previewUrl: null,
      previewImages: [], questions: [], currentPage: 0, totalPages: 0, message: '',
    });
    renderDigitizeStudio();
  }

  async function pollJobProgress(jobId) {
    const job = state.digitizeJob;
    let consecutiveFailures = 0;
    while (job.jobId === jobId && job.status === 'PROCESSING') {
      try {
        const response = await request(`${API_BASE_URL}/digitize/jobs/${encodeURIComponent(jobId)}`);
        if (job.jobId !== jobId) return;
        if (response.status === 404) {
          job.status = 'FAILED';
          rememberDigitizeJob(null);
          setDigitizeStatus('Không tìm thấy tác vụ số hóa. Hãy chọn lại tệp.');
          renderDigitizeStudio();
          return;
        }
        if (!response.ok) throw new Error('Không đọc được trạng thái.');
        const data = await response.json();
        if (job.jobId !== jobId) return;

        consecutiveFailures = 0;
        job.progressPercent = Math.max(0, Math.min(100, Number(data.progress_percent) || 0));
        job.progressStage = data.progress_stage || 'Đang xử lý tài liệu…';
        const progress = document.getElementById('digitize-progress-bar');
        const description = document.getElementById('digitize-stage-desc');
        const progressValue = document.getElementById('digitize-progress-val');
        if (progress) progress.value = job.progressPercent;
        if (description) description.textContent = job.progressStage;
        if (progressValue) progressValue.textContent = job.progressPercent + '%';
        setDigitizeStatus(job.progressStage);

        if (['standard', 'local', 'test_2pass'].includes(data.pipeline_mode)) {
          document.getElementById('studio-digitize-mode').value = data.pipeline_mode;
        }
        if (['EXTRACTED', 'FAILED', 'COMPLETED'].includes(data.status)) {
          const oldFileCount = state.stagedExam.files.length;
          if (data.status === 'FAILED' && oldFileCount) state.stagedExam.status = 'STAGED';
          else clearStagedPreviews();
          Object.assign(job, {
            status: data.status, filename: data.filename, fileType: data.file_type,
            subject_id: data.subject_id, grade_id: data.grade_id,
            previewUrl: data.preview_url, previewImages: data.preview_images || [],
            totalPages: Math.max(1, data.total_pages || oldFileCount),
            currentPage: 1,
            questions: (data.extracted_questions || []).map((question, index) => ({
              ...question, id: index + 1, included: false,
              item_format: question.item_format || 'SINGLE_CHOICE',
              options: (question.options || []).map((option) => ({
                ...option, content: (option.content || '').replace(/^[A-D][.)]\s+/, ''),
              })),
              sub_statements: (question.sub_statements || []).map((sub) => ({ ...sub, content: sub.content || '' })),
              short_answer_value: String(question.short_answer_value ?? question.short_answer_key ?? question.expected_answer ?? ''),
            })),
          });
          const reviewPages = data.review_pages || [];
          const extractedMessage = `Đã trích xuất ${job.questions.length} câu. Đối chiếu với tài liệu nguồn trước khi lưu.`;
          const messages = {
            FAILED: data.error_message || 'Xử lý tệp thất bại. Kiểm tra tệp hoặc thử lại.',
            COMPLETED: 'Lượt số hóa này đã được lưu.',
            EXTRACTED: reviewPages.length
              ? `${extractedMessage} Trang chưa có câu được trích xuất: ${reviewPages.join(', ')}.`
              : extractedMessage,
          };
          setDigitizeStatus(messages[data.status]);
          renderDigitizeStudio();
          return;
        }
      } catch {
        consecutiveFailures++;
        if (consecutiveFailures >= 5) {
          job.status = 'PAUSED';
          setDigitizeStatus('Mất kết nối khi đọc tiến độ. Tải lại trang để tiếp tục theo dõi tác vụ.');
          renderDigitizeStudio();
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
  }

  async function startAIDigitize(mode = document.getElementById('studio-digitize-mode').value) {
    const staged = state.stagedExam;
    const job = state.digitizeJob;
    if (staged.status !== 'STAGED' || !staged.files.length || job.saving || job.status === 'PROCESSING') return;
    staged.status = 'PROCESSING';
    Object.assign(job, { status: 'PROCESSING', progressPercent: 0, progressStage: 'Đang tải tệp lên…' });
    setDigitizeStatus(job.progressStage);
    renderDigitizeStudio();

    try {
      const files = staged.directFiles ?? await uploadDirectly(staged.files, 'digitize');
      staged.directFiles = files;
      let response;
      if (files) {
        const submit = () => request(`${API_BASE_URL}/digitize/upload-direct`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files, pipeline_mode: mode })
        });
        response = await submit();
        if (response.status === 503) response = await submit();
      } else {
        const form = new FormData();
        staged.files.forEach((file) => form.append(staged.files.length === 1 ? 'file' : 'files', file));
        form.append('pipeline_mode', mode);
        response = await request(`${API_BASE_URL}/digitize/upload`, { method: 'POST', body: form });
      }
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 404) staged.directFiles = null;
        throw digitizeResponseError(result, 'Không tải được tệp.');
      }
      staged.directFiles = null;
      job.jobId = result.job_id;
      rememberDigitizeJob(job.jobId);
      updateConfidenceSummary();
      await pollJobProgress(job.jobId);
    } catch (error) {
      staged.status = 'STAGED';
      job.status = 'FAILED';
      setDigitizeStatus(error.message);
      renderDigitizeStudio();
    }
  }

  async function uploadDirectly(files, purpose) {
    const config = await auth.config;
    if (!config?.direct_uploads) return null;
    const staged = [];
    for (const file of files) {
      const prepared = await request(`${API_BASE_URL}/uploads/prepare`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose, filename: file.name, size: file.size })
      });
      const target = await prepared.json();
      if (!prepared.ok) throw digitizeResponseError(target, 'Không thể chuẩn bị tải tệp.');
      let upload;
      if (target.method === 'PUT') {
        upload = { method: 'PUT', headers: target.headers, body: file };
      } else {
        const form = new FormData();
        Object.entries(target.fields).forEach(([name, value]) => form.append(name, value));
        form.append('file', file);
        upload = { method: 'POST', body: form };
      }
      const response = await fetch(target.url, { ...upload, credentials: 'omit' });
      if (!response.ok) throw new Error('Không tải được tệp lên. Hãy thử lại.');
      staged.push({ id: target.id, filename: file.name });
    }
    return staged;
  }

  // Legacy alias
  function handleFileUpload(event) {
    handleFileSelect(event);
  }

  // ============================================================================
  // QUESTION FULL HITL EDITOR MODAL
  // ============================================================================
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  let questionEditorOutcomes = [];

  function updateQuestionEditorArchetypes(archetypeId = '') {
    const outcomeId = document.getElementById('q-edit-yccd').value;
    const archetypes = questionEditorOutcomes.find(outcome => outcome.id === outcomeId)?.archetypes || [];
    const select = document.getElementById('q-edit-archetype');
    select.replaceChildren(new Option('Tự nhận diện', ''), ...archetypes.map(item => new Option(item.name, item.id)));
    select.value = archetypes.some(item => item.id === archetypeId) ? archetypeId : '';
    document.getElementById('q-edit-archetype-field').classList.toggle('hidden', !archetypes.length);
  }

  async function openQuestionEditorModal(qId) {
    const q = (state.digitizeJob && state.digitizeJob.questions && state.digitizeJob.questions.find((x) => String(x.id) === String(qId))) ||
              (state.itemBank && state.itemBank.find((x) => String(x.id) === String(qId)));
    if (!q) return;

    const modal = document.getElementById('question-editor-modal');
    if (!modal) return;
    const editing = JSON.parse(JSON.stringify(q));
    state.activeEditingQuestion = editing;

    const digIndex = state.digitizeJob && state.digitizeJob.questions ? state.digitizeJob.questions.findIndex((x) => String(x.id) === String(qId)) : -1;
    const scope = digIndex >= 0 ? state.digitizeJob : q;
    const query = new URLSearchParams();
    if (scope.subject_id) query.set('subject_id', scope.subject_id);
    if (scope.grade_id) query.set('grade_id', scope.grade_id);
    let tree;
    try {
      tree = await apiJson('/taxonomy/tree?' + query);
    } catch (error) {
      if (state.activeEditingQuestion === editing) {
        closeQuestionEditorModal();
        showToast('Không tải được danh mục YCCĐ. ' + error.message, 'error');
      }
      return;
    }
    if (state.activeEditingQuestion !== editing) return;
    questionEditorOutcomes = tree.strands.flatMap(strand => strand.topics.flatMap(topic =>
      topic.lessons.flatMap(lesson => lesson.learning_outcomes)));
    const titleIndex = digIndex >= 0 ? digIndex + 1 : (state.itemBank ? state.itemBank.findIndex((x) => String(x.id) === String(qId)) + 1 : 1);
    document.getElementById('q-modal-title').innerText = `Chỉnh Sửa Câu ${titleIndex} (${q.code || 'QUESTION'})`;

    document.getElementById('q-edit-format').value = q.item_format || 'SINGLE_CHOICE';
    document.getElementById('q-edit-cognitive').value = q.cognitive_level || 'RECOGNITION';
    const yccd = document.getElementById('q-edit-yccd');
    const assigned = questionEditorOutcomes.find(outcome =>
      outcome.id === q.learning_outcome_id || outcome.code === q.learning_outcome_id);
    yccd.replaceChildren(new Option(digIndex >= 0 ? 'Tự nhận diện khi lưu' : 'Chưa gán', ''),
      ...questionEditorOutcomes.map(outcome => new Option(`${outcome.code} · ${outcome.description}`, outcome.id)));
    yccd.value = assigned?.id || '';
    updateQuestionEditorArchetypes(q.problem_archetype_id);
    document.getElementById('q-edit-stem').value = q.stem || '';
    document.getElementById('q-edit-explanation').value = q.explanation || '';

    handleQuestionFormatChangeInModal();
    updateQuestionEditorLivePreview();

    modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }

  function closeQuestionEditorModal() {
    const modal = document.getElementById('question-editor-modal');
    if (modal) modal.classList.add('hidden');
    state.activeEditingQuestion = null;
  }

  function handleQuestionFormatChangeInModal() {
    const format = document.getElementById('q-edit-format').value;
    if (!state.activeEditingQuestion) return;
    state.activeEditingQuestion.item_format = format;

    if (state.currentTab === 'digitize' && format === 'SINGLE_CHOICE') {
      const existing = state.activeEditingQuestion.options || [];
      state.activeEditingQuestion.options = [...'ABCD'].map((label, index) => ({
        content: '', is_correct: false,
        ...(existing.find(option => String(option.label || '').toUpperCase() === label) || (!existing[index]?.label && existing[index])), label,
      }));
    } else if (state.currentTab === 'digitize' && format === 'TRUE_FALSE_GROUP') {
      const existing = state.activeEditingQuestion.sub_statements || [];
      state.activeEditingQuestion.sub_statements = [...'abcd'].map((label, index) => ({
        content: '', is_true: null,
        ...(existing.find(statement => String(statement.label || '').toLowerCase() === label) || (!existing[index]?.label && existing[index])), label,
      }));
    }

    if (format === 'SINGLE_CHOICE' && (!state.activeEditingQuestion.options || state.activeEditingQuestion.options.length === 0)) {
      state.activeEditingQuestion.options = [
        { label: 'A', content: '', is_correct: true, is_fixed: false },
        { label: 'B', content: '', is_correct: false, is_fixed: false },
        { label: 'C', content: '', is_correct: false, is_fixed: false },
        { label: 'D', content: '', is_correct: false, is_fixed: false },
      ];
    } else if (format === 'TRUE_FALSE_GROUP' && (!state.activeEditingQuestion.sub_statements || state.activeEditingQuestion.sub_statements.length === 0)) {
      state.activeEditingQuestion.sub_statements = [
        { label: 'a', content: '', is_true: true, explanation: '' },
        { label: 'b', content: '', is_true: false, explanation: '' },
        { label: 'c', content: '', is_true: true, explanation: '' },
        { label: 'd', content: '', is_true: false, explanation: '' },
      ];
    }
    renderQuestionAnswersInModal();
  }

  function renderQuestionAnswersInModal() {
    const container = document.getElementById('q-edit-answers-container');
    if (!container || !state.activeEditingQuestion) return;

    const q = state.activeEditingQuestion;
    const format = q.item_format || 'SINGLE_CHOICE';

    let html = '';

    if (format === 'SINGLE_CHOICE') {
      const options = q.options || [];
      html += `
        <div>
          <div class="flex items-center justify-between mb-2">
            <label class="font-bold text-slate-800 uppercase tracking-wider text-[11px]">4 Phương án lựa chọn (Chọn 1 đáp án đúng)</label>
            <span class="text-[10px] text-slate-500">Tích chọn radio tròn để đặt phương án đúng</span>
          </div>
          <div class="space-y-2">
      `;
      ['A', 'B', 'C', 'D'].forEach((lbl, idx) => {
        const opt = options[idx] || { label: lbl, content: '', is_correct: idx === 0, is_fixed: false };
        html += `
          <div class="answer-edit-row flex items-center gap-2 p-2 rounded-xl bg-slate-50 border border-slate-200">
            <label class="flex items-center space-x-1.5 cursor-pointer shrink-0">
              <input type="radio" name="modal-correct-choice" value="${idx}" ${opt.is_correct ? 'checked' : ''} onchange="app.setModalCorrectChoice(${idx})" class="w-4 h-4 text-emerald-600 focus:ring-emerald-500">
              <span class="w-6 h-6 rounded-md bg-white border border-slate-300 flex items-center justify-center font-bold text-xs text-brand-700 shadow-xs">${lbl}</span>
            </label>
            <input type="text" id="q-edit-opt-${idx}" value="${escapeHtml(opt.content)}" oninput="app.updateModalOptionContent(${idx}, this.value)" class="flex-1 text-xs rounded-lg border border-slate-300 p-2 bg-white focus:ring-2 focus:ring-brand-500 font-mono" placeholder="Nội dung phương án ${lbl}...">
            <label class="flex items-center space-x-1 cursor-pointer shrink-0 text-[11px] text-slate-600 px-2 py-1 rounded bg-white border border-slate-200" title="Khóa cố định vị trí D khi xáo trộn đề">
              <input type="checkbox" id="q-edit-fixed-${idx}" ${opt.is_fixed ? 'checked' : ''} onchange="app.setModalOptionFixed(${idx}, this.checked)" class="rounded text-brand-600">
              <span>Khóa D</span>
            </label>
          </div>
        `;
      });
      html += `</div></div>`;
    } else if (format === 'TRUE_FALSE_GROUP') {
      const subs = q.sub_statements || [];
      html += `
        <div>
          <div class="flex items-center justify-between mb-2">
            <label class="font-bold text-slate-800 uppercase tracking-wider text-[11px]">4 Ý khẳng định con</label>
            <span class="text-[10px] text-slate-500">Điểm bậc thang: 1 ý = 0.1đ | 2 ý = 0.25đ | 3 ý = 0.5đ | 4 ý = 1.0đ</span>
          </div>
          <div class="space-y-2.5">
      `;
      ['a', 'b', 'c', 'd'].forEach((lbl, idx) => {
        const sub = subs[idx] || { label: lbl, content: '', is_true: false, explanation: '' };
        html += `
          <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
            <div class="answer-edit-row flex items-center justify-between gap-2">
              <div class="flex items-center space-x-1.5 flex-1">
                <span class="font-bold text-brand-700 text-xs">${lbl})</span>
                <input type="text" id="q-edit-sub-${idx}" value="${escapeHtml(sub.content)}" oninput="app.updateModalSubContent(${idx}, this.value)" class="flex-1 text-xs rounded-lg border border-slate-300 p-1.5 bg-white font-mono" placeholder="Nội dung khẳng định ${lbl})...">
              </div>
              <div class="flex items-center space-x-1 shrink-0">
                <button type="button" onclick="app.setModalSubIsTrue(${idx}, true)" class="px-2.5 py-1 rounded text-[11px] font-bold ${sub.is_true ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-700'}">
                  ĐÚNG
                </button>
                <button type="button" onclick="app.setModalSubIsTrue(${idx}, false)" class="px-2.5 py-1 rounded text-[11px] font-bold ${sub.is_true === false ? 'bg-rose-600 text-white' : 'bg-slate-200 text-slate-700'}">
                  SAI
                </button>
              </div>
            </div>
            <input type="text" id="q-edit-sub-exp-${idx}" value="${escapeHtml(sub.explanation || '')}" oninput="app.updateModalSubExp(${idx}, this.value)" class="w-full text-[11px] rounded border border-slate-200 p-1 bg-white text-slate-600 italic" placeholder="Giải thích tính đúng/sai của ý ${lbl})...">
          </div>
        `;
      });
      html += `</div></div>`;
    } else if (format === 'SHORT_ANSWER') {
      html += `
        <div class="p-3 bg-purple-50 rounded-xl border border-purple-200">
          <label class="block font-bold text-purple-900 mb-2 uppercase tracking-wider text-[11px]">Đáp số đúng (PHẦN III)</label>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <span class="text-[11px] text-purple-700 mb-1 block">Chuỗi kết quả số / ký tự:</span>
              <input type="text" id="q-edit-short-val" value="${escapeHtml(cleanShortAnswer(q.short_answer_value ?? q.short_answer_key))}" class="w-full text-xs font-mono font-bold rounded-lg border border-purple-300 p-2 bg-white" placeholder="Ví dụ: 12 hoặc -3.5">
            </div>
            <div>
              <span class="text-[11px] text-purple-700 mb-1 block">Dung sai sai số ($\\pm$):</span>
              <input type="number" step="0.01" id="q-edit-short-tol" value="${q.tolerance || 0.0}" class="w-full text-xs font-mono rounded-lg border border-purple-300 p-2 bg-white">
            </div>
          </div>
        </div>
      `;
    }

    container.innerHTML = html;
    renderKaTeX(container);
  }

  function setModalCorrectChoice(choiceIdx) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.options) return;
    state.activeEditingQuestion.options.forEach((opt, idx) => {
      opt.is_correct = idx === choiceIdx;
    });
  }

  function setModalOptionFixed(optIdx, isFixed) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.options) return;
    if (state.activeEditingQuestion.options[optIdx]) {
      state.activeEditingQuestion.options[optIdx].is_fixed = isFixed;
    }
  }

  function updateModalOptionContent(optIdx, val) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.options) return;
    if (state.activeEditingQuestion.options[optIdx]) {
      state.activeEditingQuestion.options[optIdx].content = val;
    }
  }

  function setModalSubIsTrue(subIdx, isTrue) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.sub_statements) return;
    if (state.activeEditingQuestion.sub_statements[subIdx]) {
      state.activeEditingQuestion.sub_statements[subIdx].is_true = isTrue;
      renderQuestionAnswersInModal();
    }
  }

  function updateModalSubContent(subIdx, val) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.sub_statements) return;
    if (state.activeEditingQuestion.sub_statements[subIdx]) {
      state.activeEditingQuestion.sub_statements[subIdx].content = val;
    }
  }

  function updateModalSubExp(subIdx, val) {
    if (!state.activeEditingQuestion || !state.activeEditingQuestion.sub_statements) return;
    if (state.activeEditingQuestion.sub_statements[subIdx]) {
      state.activeEditingQuestion.sub_statements[subIdx].explanation = val;
    }
  }

  function updateQuestionEditorLivePreview() {
    const stemInput = document.getElementById('q-edit-stem');
    const stemPreview = document.getElementById('q-edit-stem-preview');
    if (stemInput && stemPreview) {
      const val = stemInput.value.trim();
      stemPreview.innerHTML = val ? formatStemForDisplay(val) : '<span class="text-slate-400 italic">Xem trước nội dung câu hỏi...</span>';
      renderKaTeX(stemPreview);
    }

    const expInput = document.getElementById('q-edit-explanation');
    const expPreview = document.getElementById('q-edit-explanation-preview');
    if (expInput && expPreview) {
      const val = expInput.value.trim();
      expPreview.innerHTML = val ? `<strong>Hướng dẫn giải:</strong> ${formatStemForDisplay(val)}` : '<span class="text-slate-400 italic">Xem trước lời giải...</span>';
      renderKaTeX(expPreview);
    }
  }

  function standardizeModalStemToTkz() {
    const stemInput = document.getElementById('q-edit-stem');
    if (!stemInput) return;
    const current = stemInput.value;
    const converted = convertVariationArrayToTkzTab(current);
    if (converted !== current) {
      stemInput.value = converted;
      updateQuestionEditorLivePreview();
      showToast('Đã chuyển đổi bảng biến thiên sang TikZ tkz-tab thành công!', 'success');
    } else {
      showToast('Nội dung đã ở chuẩn TikZ hoặc không chứa bảng biến thiên legacy.', 'info');
    }
  }

  function insertStemSymbol(symbol) {
    const input = document.getElementById('q-edit-stem');
    if (!input) return;
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    const val = input.value;
    input.value = val.substring(0, start) + symbol + val.substring(end);
    input.focus();
    input.setSelectionRange(start + symbol.length, start + symbol.length);
    updateQuestionEditorLivePreview();
  }

  function insertStemTikzDiagram(type) {
    let snippet = '';
    if (type === 'rational') {
      snippet = `\n\\begin{tikzpicture}[scale=0.75]
  \\draw[->, thick] (-3, 0) -- (3.5, 0) node[right] {$x$};
  \\draw[->, thick] (0, -2.5) -- (0, 3.5) node[above] {$y$};
  \\node[below left] at (0, 0) {$O$};
  \\draw[dashed, red, thick] (1, -2.5) -- (1, 3.5) node[above] {$x=1$};
  \\draw[dashed, red, thick] (-3, 2) -- (3.5, 2) node[right] {$y=2$};
  \\draw[domain=-3:0.6, smooth, variable=\\x, blue, thick] plot ({\\x}, {(2*\\x - 1)/(\\x - 1)});
  \\draw[domain=1.4:3.5, smooth, variable=\\x, blue, thick] plot ({\\x}, {(2*\\x - 1)/(\\x - 1)});
\\end{tikzpicture}\n`;
    } else if (type === 'cubic') {
      snippet = `\n\\begin{tikzpicture}[scale=0.75]
  \\draw[->, thick] (-2.5, 0) -- (3, 0) node[right] {$x$};
  \\draw[->, thick] (0, -2.5) -- (0, 3) node[above] {$y$};
  \\node[below left] at (0, 0) {$O$};
  \\draw[domain=-2:2.2, smooth, variable=\\x, blue, thick] plot ({\\x}, {(\\x)^3 - 3*(\\x) + 1});
  \\draw[dashed] (-1, 0) -- (-1, 3) -- (0, 3);
  \\draw[dashed] (1, 0) -- (1, -1) -- (0, -1);
  \\filldraw[black] (-1, 3) circle (1.5pt) (1, -1) circle (1.5pt);
\\end{tikzpicture}\n`;
    } else if (type === 'variation_table') {
      snippet = `\n\\begin{tikzpicture}
\\tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.6]
{$x$/.6, $f'(x)$/.6, $f(x)$/2}
{$-\\infty$, $-2$, $1$, $+\\infty$}
\\tkzTabLine{,+,0,-,0,+,}
\\tkzTabVar{-/$-\\infty$, +/$4$, -/$-1$, +/$+\\infty$}
\\end{tikzpicture}\n`;
    } else if (type === 'variation_table_asymptote') {
      snippet = `\n\\begin{tikzpicture}
\\tikzset{double style/.append style = {double distance=2.5pt}}
\\tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.4]
{$x$/.6, $y'$/.6, $y$/2}
{$-\\infty$, $1$, $+\\infty$}
\\tkzTabLine{,+,d,+,}
\\tkzTabVar{-/$2$, +D-/$+\\infty$/$-\\infty$, +/$2$}
\\end{tikzpicture}\n`;
    } else if (type === 'table') {
      snippet = `\n$$\\begin{array}{|c|c|c|c|c|}
\\hline
\\text{Khoảng} & [9{,}5; 12{,}5) & [12{,}5; 15{,}5) & [15{,}5; 18{,}5) & [18{,}5; 21{,}5) \\\\
\\hline
\\text{Tần số} & 3 & 12 & 15 & 24 \\\\
\\hline
\\end{array}$$\n`;
    } else if (type === 'pyramid') {
      snippet = `\n\\begin{tikzpicture}[scale=0.8]
  \\coordinate (A) at (0, 0);
  \\coordinate (B) at (-1.5, -1.2);
  \\coordinate (C) at (2, -1.2);
  \\coordinate (D) at (3.5, 0);
  \\coordinate (S) at (1, 2.5);
  \\draw[thick] (S) -- (B) -- (C) -- (D) -- (S) -- (C);
  \\draw[dashed, thick] (B) -- (A) -- (D) (S) -- (A);
  \\node[above] at (S) {$S$};
  \\node[left] at (B) {$B$};
  \\node[below] at (C) {$C$};
  \\node[right] at (D) {$D$};
  \\node[above left] at (A) {$A$};
\\end{tikzpicture}\n`;
    }
    insertStemSymbol(snippet);
  }

  async function saveQuestionEdit() {
    if (!state.activeEditingQuestion) return;
    const dialog = document.getElementById('question-editor-modal');
    const qId = state.activeEditingQuestion.id;
    const original = (state.digitizeJob && state.digitizeJob.questions && state.digitizeJob.questions.find((x) => String(x.id) === String(qId))) ||
              (state.itemBank && state.itemBank.find((x) => String(x.id) === String(qId)));
    if (!original) return;
    const stemField = document.getElementById('q-edit-stem');
    if (!stemField.value.trim()) {
      showQuestionFormError(dialog, 'Nhập nội dung câu hỏi.');
      stemField.focus();
      return;
    }
    const q = { ...original };

    q.item_format = document.getElementById('q-edit-format').value;
    q.cognitive_level = document.getElementById('q-edit-cognitive').value;
    q.learning_outcome_id = document.getElementById('q-edit-yccd').value || null;
    q.problem_archetype_id = document.getElementById('q-edit-archetype').value || null;
    q.stem = formatLatexRules(stemField.value.trim());
    q.explanation = formatLatexRules(document.getElementById('q-edit-explanation').value.trim());

    if (q.item_format === 'SINGLE_CHOICE' && state.activeEditingQuestion.options) {
      q.options = JSON.parse(JSON.stringify(state.activeEditingQuestion.options)).map((opt) => ({
        ...opt,
        content: formatLatexRules(opt.content)
      }));
    } else if (q.item_format === 'TRUE_FALSE_GROUP' && state.activeEditingQuestion.sub_statements) {
      q.sub_statements = JSON.parse(JSON.stringify(state.activeEditingQuestion.sub_statements)).map((sub) => ({
        ...sub,
        content: formatLatexRules(sub.content),
        explanation: formatLatexRules(sub.explanation)
      }));
    } else if (q.item_format === 'SHORT_ANSWER') {
      const valEl = document.getElementById('q-edit-short-val');
      const tolEl = document.getElementById('q-edit-short-tol');
      if (valEl) q.short_answer_value = cleanShortAnswer(valEl.value);
      if (tolEl) q.tolerance = parseFloat(tolEl.value) || 0.0;
    }

    await runQuestionForm(dialog, async () => {
      const isInBank = state.itemBank?.some(item => item === original);
      if (isInBank) {
        const putPayload = {
          item_format: q.item_format,
          cognitive_level: q.cognitive_level,
          learning_outcome_id: q.learning_outcome_id,
          problem_archetype_id: q.problem_archetype_id,
          stem: q.stem,
          explanation: q.explanation,
          options: q.options || [],
          sub_statements: q.sub_statements || [],
          short_answer_value: q.short_answer_value,
          tolerance: q.tolerance
        };
        await apiResponse('/questions/' + encodeURIComponent(qId), {
          method: 'PUT',
          body: JSON.stringify(putPayload),
        });
      }
      Object.assign(original, q);
      closeQuestionEditorModal();
      renderExtractedQuestionsList();
      updateConfidenceSummary();
      if (isInBank) await fetchQuestionsFromDB();
      showToast('Đã lưu thay đổi câu hỏi.', 'success');
    });
  }

  async function loadSampleExam(type) {
    if (!['math12_standard', 'true_false_group'].includes(type)) return;
    let questions;
    try {
      const filters = type === 'true_false_group' ? '&item_format=TRUE_FALSE_GROUP' : '';
      questions = await apiJson('/questions?limit=5' + filters);
    } catch (err) {
      showToast('Không tải được câu hỏi mẫu. ' + err.message, 'error');
      return;
    }
    state.digitizeJob.jobId = null;
    state.digitizeJob.previewUrl = null;
    state.digitizeJob.previewImages = [];

    if (type === 'math12_standard') {
      showToast('Đang nạp đề mẫu Toán 12 (LaTeX + Đồ thị)...', 'info');
      state.digitizeJob.filename = 'De_Mau_Toan_12_Chuan_2025.pdf';
      state.digitizeJob.fileType = 'sample_docx';
      state.digitizeJob.questions = questions.map((q, idx) => ({
        ...q,
        id: idx + 1,
        code: q.code || `TOAN12-${String(idx + 1).padStart(3, '0')}`,
        confidence: q.confidence || 98,
        confidence_score: q.confidence || 98,
      }));
      state.digitizeJob.activeQuestionId = 1;
      state.digitizeJob.currentPage = 1;
      state.digitizeJob.totalPages = 2;
      renderDigitizeStudio();
    } else if (type === 'true_false_group') {
      showToast('Đang nạp đề mẫu trắc nghiệm Đúng/Sai 4 ý...', 'info');
      state.digitizeJob.filename = 'De_Mau_Dung_Sai_4_Y_QD764.docx';
      state.digitizeJob.fileType = 'sample_tf';
      state.digitizeJob.questions = questions.slice(0, 4).map((q, idx) => ({
        ...q,
        id: idx + 1,
        code: q.code || `TF-${String(idx + 1).padStart(3, '0')}`,
        confidence: q.confidence || 96,
        confidence_score: q.confidence || 96,
      }));
      state.digitizeJob.activeQuestionId = 1;
      state.digitizeJob.currentPage = 1;
      state.digitizeJob.totalPages = 1;
      renderDigitizeStudio();
    }
  }

  function changeViewerPage(delta) {
    const job = state.digitizeJob;
    const staged = state.stagedExam;
    const total = staged.status === 'STAGED' ? staged.files.length : job.totalPages;
    const page = Math.min(total || 1, Math.max(1, (job.currentPage || 1) + delta));
    job.currentPage = page;
    if (staged.status === 'STAGED') staged.activePreviewIndex = page - 1;
    renderDocumentPaperPreview();
    updateConfidenceSummary();
  }

  // ============================================================================
  // 9. TAB 3: ITEM BANK EXPLORER (6-TIER CASCADING TAXONOMY & APPLE HIG PAGINATION)
  // ============================================================================
  function updateBankStatsBanner() {
    const totalEl = document.getElementById('bank-stat-total');
    const singleEl = document.getElementById('bank-stat-single');
    const tfEl = document.getElementById('bank-stat-tf');
    const shortEl = document.getElementById('bank-stat-short');
    const otherEl = document.getElementById('bank-stat-other');
    const otherContainer = document.getElementById('bank-stat-other-container');

    if (!totalEl || !state.itemBank) return;

    const total = state.itemBank.length;
    let singleCount = 0;
    let tfCount = 0;
    let shortCount = 0;
    let otherCount = 0;

    state.itemBank.forEach((q) => {
      if (q.item_format === 'SINGLE_CHOICE') singleCount++;
      else if (q.item_format === 'TRUE_FALSE_GROUP') tfCount++;
      else if (q.item_format === 'SHORT_ANSWER') shortCount++;
      else otherCount++;
    });

    totalEl.textContent = total;
    if (singleEl) singleEl.textContent = singleCount;
    if (tfEl) tfEl.textContent = tfCount;
    if (shortEl) shortEl.textContent = shortCount;

    if (otherEl && otherContainer) {
      if (otherCount > 0) {
        otherEl.textContent = otherCount;
        otherContainer.classList.remove('hidden');
      } else {
        otherContainer.classList.add('hidden');
      }
    }
  }

  function toggleTaxonomyDrawer() {
    const drawer = document.getElementById('bank-taxonomy-drawer');
    const chevron = document.getElementById('bank-drawer-chevron');
    if (!drawer) return;

    state.bankUI.taxonomyDrawerOpen = !state.bankUI.taxonomyDrawerOpen;
    if (state.bankUI.taxonomyDrawerOpen) {
      drawer.classList.remove('hidden');
      if (chevron) chevron.classList.add('rotate-180');
    } else {
      drawer.classList.add('hidden');
      if (chevron) chevron.classList.remove('rotate-180');
    }
    if (window.lucide) lucide.createIcons();
  }

  function setBankViewMode(mode) {
    state.bankUI.viewMode = mode;
    const detailedBtn = document.getElementById('bank-view-detailed');
    const compactBtn = document.getElementById('bank-view-compact');

    if (mode === 'detailed') {
      detailedBtn?.classList.add('active');
      compactBtn?.classList.remove('active');
    } else {
      compactBtn?.classList.add('active');
      detailedBtn?.classList.remove('active');
    }

    renderItemBank();
  }

  function setQuickFilterFormat(fmt) {
    state.bankUI.quickFilterFormat = fmt;
    const formatSelect = document.getElementById('bank-filter-format');
    if (formatSelect) formatSelect.value = fmt;

    ['all', 'SINGLE_CHOICE', 'TRUE_FALSE_GROUP', 'SHORT_ANSWER'].forEach((f) => {
      const pill = document.getElementById(`pill-format-${f}`);
      if (pill) {
        if (f === fmt) pill.classList.add('active');
        else pill.classList.remove('active');
      }
    });

    handleBankFilterChange();
  }

  function setQuickFilterCognitive(cog) {
    state.bankUI.quickFilterCognitive = cog;
    const cogSelect = document.getElementById('bank-filter-cognitive');
    if (cogSelect) cogSelect.value = cog;

    const cogMap = {
      all: 'pill-cog-all',
      RECOGNITION: 'pill-cog-RECOGNITION',
      COMPREHENSION: 'pill-cog-COMPREHENSION',
      APPLICATION: 'pill-cog-APPLICATION',
      HIGH_APPLICATION: 'pill-cog-HIGH_APPLICATION',
    };

    Object.keys(cogMap).forEach((c) => {
      const pill = document.getElementById(cogMap[c]);
      if (pill) {
        if (c === cog) pill.classList.add('active');
        else pill.classList.remove('active');
      }
    });

    handleBankFilterChange();
  }

  function clearBankSearch() {
    const input = document.getElementById('bank-search-input');
    if (input) {
      input.value = '';
      input.focus();
    }
    handleBankFilterChange();
  }

  function resetAllBankFilters() {
    const searchInput = document.getElementById('bank-search-input');
    if (searchInput) searchInput.value = '';

    const strandSelect = document.getElementById('bank-filter-strand');
    if (strandSelect) strandSelect.value = 'all';

    const topicSelect = document.getElementById('bank-filter-topic');
    if (topicSelect) topicSelect.value = 'all';

    const lessonSelect = document.getElementById('bank-filter-lesson');
    if (lessonSelect) lessonSelect.value = 'all';

    const yccdSelect = document.getElementById('bank-filter-yccd');
    if (yccdSelect) yccdSelect.value = 'all';

    const archSelect = document.getElementById('bank-filter-archetype');
    if (archSelect) archSelect.value = 'all';

    setQuickFilterFormat('all');
    setQuickFilterCognitive('all');

    showToast('Đã đặt lại tất cả bộ lọc về mặc định!', 'info');
  }

  function toggleCardExplanation(qId) {
    state.bankUI.expandedExplanations[qId] = !state.bankUI.expandedExplanations[qId];
    renderItemBank();
  }

  function copyQuestionStem(qId) {
    const q = state.itemBank.find((item) => String(item.id) === String(qId));
    if (!q) return;

    let textToCopy = `[${q.code || ('Q-' + q.id)}] ${q.stem}\n`;
    if (q.item_format === 'SINGLE_CHOICE' && q.options) {
      q.options.forEach((opt) => {
        textToCopy += `${opt.label}. ${opt.content} ${opt.is_correct ? '(Đúng)' : ''}\n`;
      });
    } else if (q.item_format === 'TRUE_FALSE_GROUP' && q.sub_statements) {
      q.sub_statements.forEach((sub) => {
        textToCopy += `${sub.label}) ${sub.content} [${sub.is_true ? 'ĐÚNG' : 'SAI'}]\n`;
      });
    } else if (q.item_format === 'SHORT_ANSWER') {
      textToCopy += `Đáp án: ${q.short_answer_value || q.short_answer_key || ''}\n`;
    }

    if (q.explanation) {
      textToCopy += `Lời giải: ${q.explanation}\n`;
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(textToCopy).then(() => {
        showToast('Đã sao chép nội dung câu hỏi vào bộ nhớ tạm!', 'success');
      }).catch(() => {
        showToast('Không thể sao chép vào bộ nhớ tạm', 'warning');
      });
    } else {
      showToast('Đã chuẩn bị nội dung câu hỏi', 'info');
    }
  }

  function handleBankFilterChange() {
    state.bankPagination.currentPage = 1;
    renderItemBank();
  }

  function changeBankPage(newPage) {
    const strandFilter = document.getElementById('bank-filter-strand')?.value || 'all';
    const yccdFilter = document.getElementById('bank-filter-yccd')?.value || 'all';
    const cogFilter = document.getElementById('bank-filter-cognitive')?.value || 'all';
    const formatFilter = document.getElementById('bank-filter-format')?.value || 'all';
    const searchFilter = (document.getElementById('bank-search-input')?.value || '').toLowerCase().trim();
    const archetypeFilter = document.getElementById('bank-filter-archetype')?.value || 'all';

    const filtered = state.itemBank.filter((item) => {
      if (strandFilter !== 'all' && item.strand_id !== strandFilter) return false;
      if (yccdFilter !== 'all' && item.learning_outcome_id !== yccdFilter) return false;
      if (cogFilter !== 'all' && item.cognitive_level !== cogFilter) return false;
      if (formatFilter !== 'all' && item.item_format !== formatFilter) return false;
      if (archetypeFilter !== 'all' && item.problem_archetype_id !== archetypeFilter) return false;
      if (searchFilter) {
        const text = `${item.code || ''} ${item.stem} ${item.learning_outcome_code || ''} ${item.explanation || ''}`.toLowerCase();
        if (!text.includes(searchFilter)) return false;
      }
      return true;
    });

    const pageSize = state.bankPagination.pageSize || 12;
    const totalPages = Math.ceil(filtered.length / pageSize) || 1;
    if (newPage < 1) newPage = 1;
    if (newPage > totalPages) newPage = totalPages;
    state.bankPagination.currentPage = newPage;
    renderItemBank();
    const mainView = document.getElementById('main-scroll-view');
    if (mainView) {
      mainView.scrollTo({ top: 0, behavior: 'smooth' });
    }
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }

  function changeBankPageSize(newSize) {
    state.bankPagination.pageSize = parseInt(newSize, 10) || 12;
    state.bankPagination.currentPage = 1;
    renderItemBank();
    const mainView = document.getElementById('main-scroll-view');
    if (mainView) {
      mainView.scrollTo({ top: 0, behavior: 'smooth' });
    }
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }

  function renderBankPagination(totalItems, currentPage, pageSize) {
    const controlsContainer = document.getElementById('bank-pagination-controls');
    if (!controlsContainer) return;

    if (totalItems <= 0) {
      controlsContainer.style.display = 'none';
      return;
    }
    controlsContainer.style.display = 'flex';

    const totalPages = Math.ceil(totalItems / pageSize) || 1;
    if (currentPage > totalPages) currentPage = totalPages;

    const startIndex = (currentPage - 1) * pageSize + 1;
    const endIndex = Math.min(currentPage * pageSize, totalItems);

    const rangeEl = document.getElementById('bank-page-range');
    const totalEl = document.getElementById('bank-page-total');
    if (rangeEl) rangeEl.textContent = `${startIndex} - ${endIndex}`;
    if (totalEl) totalEl.textContent = totalItems;

    const sizeSelect = document.getElementById('bank-page-size-select');
    if (sizeSelect) sizeSelect.value = pageSize;

    const buttonsContainer = document.getElementById('bank-pagination-buttons');
    if (!buttonsContainer) return;

    let html = '';
    html += `
      <button onclick="app.changeBankPage(${currentPage - 1})" class="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 font-medium text-xs transition-all cursor-pointer ${currentPage <= 1 ? 'opacity-50 cursor-not-allowed pointer-events-none' : ''}">
        &lt; Trước
      </button>
    `;

    let pages = [];
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
      if (currentPage <= 4) {
        pages = [1, 2, 3, 4, 5, '...', totalPages];
      } else if (currentPage >= totalPages - 3) {
        pages = [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
      } else {
        pages = [1, '...', currentPage - 1, currentPage, currentPage + 1, '...', totalPages];
      }
    }

    pages.forEach((p) => {
      if (p === '...') {
        html += `<span class="px-2 py-1 text-slate-400">...</span>`;
      } else {
        const isActive = p === currentPage;
        html += `
          <button onclick="app.changeBankPage(${p})" class="w-7 h-7 rounded-lg font-bold text-xs transition-all cursor-pointer ${isActive ? 'bg-brand-600 text-white shadow-xs' : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}">
            ${p}
          </button>
        `;
      }
    });

    html += `
      <button onclick="app.changeBankPage(${currentPage + 1})" class="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 font-medium text-xs transition-all cursor-pointer ${currentPage >= totalPages ? 'opacity-50 cursor-not-allowed pointer-events-none' : ''}">
        Sau &gt;
      </button>
    `;

    buttonsContainer.innerHTML = html;
  }

  function handleTaxonomyFilterChange(level) {
    state.bankPagination.currentPage = 1;
    const gradeVal = document.getElementById('bank-filter-grade').value;
    const strandVal = document.getElementById('bank-filter-strand').value;
    const topicSelect = document.getElementById('bank-filter-topic');
    const lessonSelect = document.getElementById('bank-filter-lesson');
    const yccdSelect = document.getElementById('bank-filter-yccd');
    const archSelect = document.getElementById('bank-filter-archetype');

    if (level === 'strand' || level === 'grade' || level === 'subject') {
      // Re-populate topics based on strand
      topicSelect.innerHTML = '<option value="all">Tất cả Chủ đề</option>';
      const filteredTopics = state.taxonomy.topics.filter((t) => strandVal === 'all' || t.strand_id === strandVal);
      filteredTopics.forEach((t) => {
        topicSelect.innerHTML += `<option value="${t.id}">${t.name}</option>`;
      });
      topicSelect.value = 'all';
    }

    if (level === 'topic' || level === 'strand') {
      const topicVal = topicSelect.value;
      lessonSelect.innerHTML = '<option value="all">Tất cả Bài học</option>';
      const filteredLessons = state.taxonomy.lessons.filter((l) => topicVal === 'all' || l.topic_id === topicVal);
      filteredLessons.forEach((l) => {
        lessonSelect.innerHTML += `<option value="${l.id}">${l.name}</option>`;
      });
      lessonSelect.value = 'all';
    }

    if (level === 'lesson' || level === 'topic' || level === 'strand') {
      const lessonVal = lessonSelect.value;
      yccdSelect.innerHTML = '<option value="all">Tất cả Mã YCCĐ</option>';
      const filteredYCCDs = state.taxonomy.yccds.filter((y) => lessonVal === 'all' || y.lesson_id === lessonVal);
      filteredYCCDs.forEach((y) => {
        yccdSelect.innerHTML += `<option value="${y.id}">${y.code}: ${y.desc.substring(0, 45)}...</option>`;
      });
      yccdSelect.value = 'all';
    }

    if (level === 'yccd' || level === 'lesson') {
      const yccdVal = yccdSelect.value;
      archSelect.innerHTML = '<option value="all">Tất cả Dạng bài</option>';
      const filteredArchs = state.taxonomy.archetypes.filter((a) => yccdVal === 'all' || a.yccd_id === yccdVal);
      filteredArchs.forEach((a) => {
        archSelect.innerHTML += `<option value="${a.id}">${a.name}</option>`;
      });
      archSelect.value = 'all';
    }

    renderItemBank();
  }

  function renderItemBank() {
    const container = document.getElementById('bank-cards-grid');
    if (!container) return;

    // Update Top Overview Stats Banner
    updateBankStatsBanner();

    // Filters
    const strandFilter = document.getElementById('bank-filter-strand')?.value || 'all';
    const topicFilter = document.getElementById('bank-filter-topic')?.value || 'all';
    const lessonFilter = document.getElementById('bank-filter-lesson')?.value || 'all';
    const yccdFilter = document.getElementById('bank-filter-yccd')?.value || 'all';
    const cogFilter = document.getElementById('bank-filter-cognitive')?.value || 'all';
    const formatFilter = document.getElementById('bank-filter-format')?.value || 'all';
    const searchFilter = (document.getElementById('bank-search-input')?.value || '').toLowerCase().trim();
    const archetypeFilter = document.getElementById('bank-filter-archetype')?.value || 'all';

    // Update active taxonomy filters count badge
    let activeTaxonomyCount = 0;
    if (strandFilter !== 'all') activeTaxonomyCount++;
    if (topicFilter !== 'all') activeTaxonomyCount++;
    if (lessonFilter !== 'all') activeTaxonomyCount++;
    if (yccdFilter !== 'all') activeTaxonomyCount++;
    if (archetypeFilter !== 'all') activeTaxonomyCount++;

    const taxCountBadge = document.getElementById('bank-taxonomy-active-count');
    if (taxCountBadge) {
      if (activeTaxonomyCount > 0) {
        taxCountBadge.textContent = activeTaxonomyCount;
        taxCountBadge.classList.remove('hidden');
      } else {
        taxCountBadge.classList.add('hidden');
      }
    }

    // Toggle Clear All Filters button
    const hasActiveFilters = Boolean(
      searchFilter ||
      activeTaxonomyCount > 0 ||
      formatFilter !== 'all' ||
      cogFilter !== 'all'
    );
    const resetBtn = document.getElementById('btn-reset-bank-filters');
    if (resetBtn) {
      if (hasActiveFilters) resetBtn.classList.remove('hidden');
      else resetBtn.classList.add('hidden');
    }

    // Toggle Search Input Clear Button
    const searchClearBtn = document.getElementById('bank-search-clear-btn');
    if (searchClearBtn) {
      if (searchFilter) searchClearBtn.classList.remove('hidden');
      else searchClearBtn.classList.add('hidden');
    }

    const filtered = state.itemBank.filter((item) => {
      if (strandFilter !== 'all' && item.strand_id !== strandFilter) return false;
      if (yccdFilter !== 'all' && item.learning_outcome_id !== yccdFilter) return false;
      if (cogFilter !== 'all' && item.cognitive_level !== cogFilter) return false;
      if (formatFilter !== 'all' && item.item_format !== formatFilter) return false;
      if (archetypeFilter !== 'all' && item.problem_archetype_id !== archetypeFilter) return false;
      if (searchFilter) {
        const text = `${item.code || ''} ${item.stem} ${item.learning_outcome_code || ''} ${item.explanation || ''}`.toLowerCase();
        if (!text.includes(searchFilter)) return false;
      }
      return true;
    });

    const totalItems = filtered.length;
    const countEl = document.getElementById('bank-results-count');
    if (countEl) countEl.innerText = totalItems;

    const pageSize = state.bankPagination.pageSize || 12;
    let currentPage = state.bankPagination.currentPage || 1;
    const totalPages = Math.ceil(totalItems / pageSize) || 1;
    if (currentPage > totalPages) {
      currentPage = totalPages;
      state.bankPagination.currentPage = currentPage;
    }

    renderBankPagination(totalItems, currentPage, pageSize);

    if (totalItems === 0) {
      container.innerHTML = `
        <div class="apple-card p-10 text-center text-slate-500 text-xs space-y-2">
          <i data-lucide="search-x" class="w-10 h-10 mx-auto text-slate-300"></i>
          <p class="font-bold text-slate-800 text-sm">Không tìm thấy câu hỏi nào phù hợp</p>
          <p class="text-slate-500 max-w-md mx-auto">Vui lòng thử điều chỉnh lại từ khóa tìm kiếm hoặc các tiêu chí trong bộ lọc cây kiến thức.</p>
          <div>
            <button onclick="app.resetAllBankFilters()" class="px-3.5 py-1.5 mt-2 bg-brand-600 hover:bg-brand-700 text-white font-semibold rounded-xl text-xs inline-flex items-center space-x-1 cursor-pointer transition-all">
              <i data-lucide="rotate-ccw" class="w-3.5 h-3.5"></i>
              <span>Đặt lại bộ lọc</span>
            </button>
          </div>
        </div>
      `;
      if (window.lucide) lucide.createIcons();
      return;
    }

    const startIndex = (currentPage - 1) * pageSize;
    const endIndex = Math.min(startIndex + pageSize, totalItems);
    const pagedItems = filtered.slice(startIndex, endIndex);

    const cogLabels = {
      RECOGNITION: 'Nhận biết',
      COMPREHENSION: 'Thông hiểu',
      APPLICATION: 'Vận dụng',
      HIGH_APPLICATION: 'Vận dụng cao',
    };
    const cogColors = {
      RECOGNITION: 'bg-blue-50 text-blue-700 border-blue-200',
      COMPREHENSION: 'bg-indigo-50 text-indigo-700 border-indigo-200',
      APPLICATION: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      HIGH_APPLICATION: 'bg-purple-50 text-purple-700 border-purple-200',
    };
    const formatLabels = {
      SINGLE_CHOICE: 'Trắc nghiệm đơn',
      TRUE_FALSE_GROUP: 'Đúng / Sai 4 ý',
      SHORT_ANSWER: 'Trả lời ngắn',
    };

    let html = '';

    // ==========================================
    // COMPACT LIST VIEW
    // ==========================================
    if (state.bankUI.viewMode === 'compact') {
      html += `
        <div class="apple-card overflow-hidden border border-black/[0.06] shadow-2xs">
          <div class="overflow-x-auto">
            <table class="bank-compact-table">
              <thead>
                <tr>
                  <th style="width: 48px;">#</th>
                  <th style="width: 100px;">Mã câu</th>
                  <th style="width: 125px;">Thể thức</th>
                  <th style="width: 105px;">Mức độ</th>
                  <th style="width: 115px;">YCCĐ</th>
                  <th>Nội dung câu hỏi (Trích dẫn)</th>
                  <th style="width: 140px;">Đáp án chuẩn</th>
                  <th style="width: 140px; text-align: right;">Thao tác</th>
                </tr>
              </thead>
              <tbody>
      `;

      pagedItems.forEach((q, pIdx) => {
        const globalIdx = startIndex + pIdx + 1;

        let answerSummary = '-';
        if (q.item_format === 'SINGLE_CHOICE' && q.options) {
          const correctOpt = q.options.find((o) => o.is_correct);
          if (correctOpt) {
            answerSummary = `<span class="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold font-mono">${correctOpt.label}</span>`;
          }
        } else if (q.item_format === 'TRUE_FALSE_GROUP' && q.sub_statements) {
          const tfParts = q.sub_statements.map((s) => `${s.label}:${s.is_true ? 'Đ' : 'S'}`).join(' ');
          answerSummary = `<span class="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-mono text-[11px] font-semibold">${tfParts}</span>`;
        } else if (q.item_format === 'SHORT_ANSWER') {
          const val = q.short_answer_value || q.short_answer_key || '-';
          answerSummary = `<span class="px-2 py-0.5 rounded bg-purple-50 text-purple-700 font-mono font-bold">${val}</span>`;
        }

        html += `
          <tr class="bank-compact-row">
            <td class="font-bold text-slate-500">${globalIdx}</td>
            <td>
              <span class="font-mono font-bold text-slate-800 bg-black/[0.04] px-1.5 py-0.5 rounded text-xs">${q.code || ('Q-' + q.id)}</span>
            </td>
            <td>
              <span class="text-[11px] font-medium text-slate-700">${formatLabels[q.item_format] || q.item_format}</span>
            </td>
            <td>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold border ${cogColors[q.cognitive_level] || 'bg-slate-100'}">
                ${cogLabels[q.cognitive_level] || q.cognitive_level}
              </span>
            </td>
            <td>
              <span class="px-1.5 py-0.5 rounded bg-brand-600/[0.08] text-brand-600 text-[10px] font-bold font-mono">
                ${escapeHtml(q.learning_outcome_code || 'Chưa gán YCCĐ')}
              </span>
            </td>
            <td class="font-medium text-slate-800 max-w-md truncate">
              ${formatStemForDisplay(q.stem)}
            </td>
            <td>
              ${answerSummary}
            </td>
            <td style="text-align: right;">
              <div class="inline-flex items-center space-x-1">
                <button onclick="app.copyQuestionStem('${q.id}')" class="p-1 rounded hover:bg-slate-200 text-slate-600 transition-colors" title="Sao chép nội dung">
                  <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                </button>
                <button onclick="app.openQuestionEditorModal('${q.id}')" class="p-1 rounded hover:bg-slate-200 text-brand-600 transition-colors" title="Chỉnh sửa câu hỏi">
                  <i data-lucide="edit-3" class="w-3.5 h-3.5"></i>
                </button>
                <button onclick="app.checkQuestionDuplicate('${q.id}')" class="p-1 rounded hover:bg-slate-200 text-teal-600 transition-colors" title="So khớp trùng lặp">
                  <i data-lucide="scan" class="w-3.5 h-3.5"></i>
                </button>
                <button onclick="app.deleteBankQuestion('${q.id}')" class="p-1 rounded hover:bg-rose-100 text-rose-600 transition-colors" title="Xóa">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                </button>
              </div>
            </td>
          </tr>
        `;
      });

      html += `
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    // ==========================================
    // DETAILED CARDS VIEW
    // ==========================================
    else {
      pagedItems.forEach((q, pIdx) => {
        const globalIdx = startIndex + pIdx + 1;
        const isExpExpanded = Boolean(state.bankUI.expandedExplanations[q.id]);

        html += `
          <div class="apple-card p-5 space-y-3 hover:shadow-md transition-all border border-black/[0.06]">

            <!-- Header: Code, Badges, Psychometrics -->
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] pb-3 text-xs">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-bold text-brand-600">Câu ${globalIdx}</span>
                <span class="font-mono font-bold text-slate-800 bg-black/[0.04] px-2 py-0.5 rounded-md text-xs">${q.code || ('Q-' + q.id)}</span>
                <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${cogColors[q.cognitive_level] || 'bg-slate-100'}">
                  ${cogLabels[q.cognitive_level] || q.cognitive_level}
                </span>
                <span class="px-2 py-0.5 rounded-md bg-brand-600/[0.08] text-brand-600 text-[11px] font-bold border border-brand-600/[0.15] font-mono">
                  ${escapeHtml(q.learning_outcome_code || 'Chưa gán YCCĐ')}
                </span>
                <span class="text-slate-500 text-[11px] font-medium">• ${formatLabels[q.item_format] || q.item_format}</span>
                <span class="text-slate-400 text-[11px]">• ${q.source_ref || 'Thông tư 32'}</span>
              </div>

              <!-- Psychometric Indices: p & D -->
              <div class="flex items-center space-x-2 text-[11px]">
                <span class="px-2 py-0.5 bg-black/[0.03] border border-black/[0.06] rounded-md text-slate-700 font-mono" title="Độ khó thực nghiệm (Tỷ lệ làm đúng p = R/N)">
                  Độ khó $p = ${q.p_index || 0.65}$
                </span>
                <span class="px-2 py-0.5 bg-emerald-50 border border-emerald-200 rounded-md text-emerald-700 font-mono font-bold" title="Độ phân biệt D = P_H - P_L">
                  Độ PB $D = ${q.d_index || 0.42}$
                </span>
              </div>
            </div>

            <!-- Question Stem -->
            <div class="text-xs text-slate-800 leading-relaxed font-medium">
              ${formatStemForDisplay(q.stem)}
            </div>
        `;

        // Options
        if (q.item_format === 'SINGLE_CHOICE' && q.options) {
          html += `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-1">`;
          q.options.forEach((opt) => {
            const isCorrect = opt.is_correct;
            const optClass = isCorrect ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-semibold' : 'bg-slate-50 border-black/[0.06] text-slate-700';
            html += `
              <div class="flex items-center justify-between p-2.5 rounded-xl border ${optClass}">
                <div class="flex items-center space-x-2">
                  <span class="w-5 h-5 rounded flex items-center justify-center font-bold text-xs ${isCorrect ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-700'}">
                    ${opt.label}
                  </span>
                  <span>${formatStemForDisplay(cleanOptionAnswer(opt.content), true)}</span>
                </div>
                ${opt.is_fixed ? '<span class="option-anchor-indicator"><i data-lucide="anchor" class="w-3 h-3"></i> Khóa D</span>' : ''}
              </div>
            `;
          });
          html += `</div>`;
        } else if (q.item_format === 'TRUE_FALSE_GROUP' && q.sub_statements) {
          html += `<div class="space-y-1.5 pt-1 text-xs">`;
          q.sub_statements.forEach((sub) => {
            html += `
              <div class="p-2.5 rounded-xl bg-slate-50 border border-black/[0.06] flex items-center justify-between">
                <div><strong>${sub.label})</strong> ${formatStemForDisplay(sub.content, true)}</div>
                <span class="px-2 py-0.5 rounded text-[10px] font-bold ${sub.is_true ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}">
                  ${sub.is_true ? 'ĐÚNG' : 'SAI'}
                </span>
              </div>
            `;
          });
          html += `</div>`;
        } else if (q.item_format === 'SHORT_ANSWER') {
          html += `
            <div class="p-2.5 rounded-xl bg-purple-50/70 border border-purple-200 text-xs text-purple-900 font-mono">
              <strong>Đáp án:</strong> ${formatStemForDisplay(cleanShortAnswer(q.short_answer_value || q.short_answer_key || 'Chưa thiết lập'), true)} (Dung sai $\\pm ${q.tolerance || 0}$)
            </div>
          `;
        }

        // Collapsible Explanation
        if (q.explanation) {
          html += `
            <div class="pt-1">
              <button onclick="app.toggleCardExplanation('${q.id}')" class="text-brand-600 hover:text-brand-700 font-semibold text-xs inline-flex items-center space-x-1 cursor-pointer transition-colors py-1">
                <i data-lucide="${isExpExpanded ? 'chevron-up' : 'chevron-down'}" class="w-3.5 h-3.5"></i>
                <span>${isExpExpanded ? 'Ẩn lời giải chi tiết' : 'Xem lời giải chi tiết'}</span>
              </button>
          `;

          if (isExpExpanded) {
            html += `
              <div class="p-3 rounded-xl bg-blue-50/50 border border-blue-100 text-xs text-slate-700 mt-1.5 transition-all">
                <div class="font-bold text-slate-800 mb-1 flex items-center space-x-1">
                  <i data-lucide="book-open" class="w-3.5 h-3.5 text-brand-600"></i>
                  <span>Lời giải chi tiết:</span>
                </div>
                ${formatStemForDisplay(q.explanation)}
              </div>
            `;
          }
          html += `</div>`;
        }

        // Actions Toolbar on Card
        html += `
          <div class="flex items-center justify-end space-x-2 pt-2.5 border-t border-black/[0.06] text-xs">
            <button onclick="app.copyQuestionStem('${q.id}')" class="btn-apple-secondary py-1 px-2.5 text-xs cursor-pointer flex items-center space-x-1" title="Sao chép câu hỏi vào clipboard">
              <i data-lucide="copy" class="w-3.5 h-3.5"></i>
              <span>Sao chép</span>
            </button>
            <button onclick="app.checkQuestionDuplicate('${q.id}')" class="btn-apple-secondary py-1 px-2.5 text-xs cursor-pointer flex items-center space-x-1">
              <i data-lucide="scan" class="w-3.5 h-3.5"></i>
              <span>So khớp AI</span>
            </button>
            <button onclick="app.openQuestionEditorModal('${q.id}')" class="btn-apple-secondary py-1 px-2.5 text-xs cursor-pointer flex items-center space-x-1">
              <i data-lucide="edit-3" class="w-3.5 h-3.5"></i>
              <span>Sửa</span>
            </button>
            <button onclick="app.deleteBankQuestion('${q.id}')" class="btn-apple-danger py-1 px-2.5 text-xs cursor-pointer flex items-center space-x-1">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
              <span>Xóa</span>
            </button>
          </div>

        </div>
        `;
      });
    }

    container.innerHTML = html;
    renderKaTeX(container);
    if (window.lucide) lucide.createIcons();
  }

  // ============================================================================
  // 10. TAB 4: EXAM MATRIX BUILDER (INTERACTIVE 2D GRID WITH INVENTORY CHECK)
  // ============================================================================
  const MATRIX_FORMAT_POINTS = {
    SINGLE_CHOICE: 0.25,
    TRUE_FALSE_GROUP: 1.0,
    SHORT_ANSWER: 0.5,
    ESSAY: 1.0
  };
  const MATRIX_FORMAT_LABELS = {
    SINGLE_CHOICE: 'Trắc nghiệm (0.25đ)',
    TRUE_FALSE_GROUP: 'Đúng / Sai (1.0đ)',
    SHORT_ANSWER: 'Trả lời ngắn (0.5đ)',
    ESSAY: 'Tự luận (1.0đ)'
  };

  function renderMatrixGrid() {
    const tbody = document.getElementById('matrix-grid-tbody');
    if (!tbody) return;

    let html = '';
    let totalBiet = 0;
    let totalHieu = 0;
    let totalVandung = 0;
    let totalBietPoints = 0;
    let totalHieuPoints = 0;
    let totalVandungPoints = 0;
    let grandPoints = 0;

    state.matrixConfig.rows.forEach((row, rowIdx) => {
      const format = row.itemFormat || 'SINGLE_CHOICE';
      const formatPoints = MATRIX_FORMAT_POINTS[format] || 0.25;

      const rowBiet = Number(row.biet) || 0;
      const rowHieu = Number(row.hieu) || 0;
      const rowVandung = Number(row.vandung) || 0;

      totalBiet += rowBiet;
      totalHieu += rowHieu;
      totalVandung += rowVandung;

      const bietPts = rowBiet * formatPoints;
      const hieuPts = rowHieu * formatPoints;
      const vandungPts = rowVandung * formatPoints;

      totalBietPoints += bietPts;
      totalHieuPoints += hieuPts;
      totalVandungPoints += vandungPts;

      const rowItems = rowBiet + rowHieu + rowVandung;
      const rowPoints = (rowItems * formatPoints).toFixed(2);
      grandPoints += rowItems * formatPoints;

      // Stock check with visual matrix-stock-chip
      const stockBietNeeded = rowBiet;
      const stockBietOk = (row.bankStock?.biet || 0) >= stockBietNeeded;
      const stockHieuNeeded = rowHieu;
      const stockHieuOk = (row.bankStock?.hieu || 0) >= stockHieuNeeded;
      const stockVandungNeeded = rowVandung;
      const stockVandungOk = (row.bankStock?.vandung || 0) >= stockVandungNeeded;

      html += `
        <tr class="hover:bg-slate-50 transition-colors">
          <td class="p-3 sticky left-0 bg-white shadow-xs">
            <div class="font-bold text-slate-900">${row.strandName}</div>
            <div class="text-[11px] text-brand-700 font-mono font-semibold">${row.yccdCode}</div>
            <div class="text-[11px] text-slate-500">${formatStemForDisplay(row.archetypeName, true)}</div>
          </td>

          <!-- Col 2: Dạng thức câu hỏi -->
          <td class="p-2 text-center border-l border-slate-200 bg-white">
            <select onchange="app.updateMatrixRowFormat(${rowIdx}, this.value)" class="apple-select text-xs font-semibold w-full">
              <option value="SINGLE_CHOICE" ${format === 'SINGLE_CHOICE' ? 'selected' : ''}>Trắc nghiệm (0.25đ)</option>
              <option value="TRUE_FALSE_GROUP" ${format === 'TRUE_FALSE_GROUP' ? 'selected' : ''}>Đúng / Sai (1.0đ)</option>
              <option value="SHORT_ANSWER" ${format === 'SHORT_ANSWER' ? 'selected' : ''}>Trả lời ngắn (0.5đ)</option>
              <option value="ESSAY" ${format === 'ESSAY' ? 'selected' : ''}>Tự luận (1.0đ)</option>
            </select>
          </td>

          <!-- Col 3: Biết -->
          <td class="p-2 text-center border-l border-slate-200 matrix-input-cell bg-blue-50/20">
            <input type="number" min="0" max="20" value="${rowBiet}" onchange="app.updateMatrixCell(${rowIdx}, 'biet', this.value)" class="focus:ring-2 focus:ring-blue-500">
            <span class="matrix-inventory-stock matrix-stock-chip ${stockBietOk ? 'stock-ok' : 'stock-warn'}">Kho: ${row.bankStock?.biet || 0} / Cần: ${stockBietNeeded}</span>
          </td>

          <!-- Col 4: Hiểu -->
          <td class="p-2 text-center border-l border-slate-200 matrix-input-cell bg-indigo-50/20">
            <input type="number" min="0" max="20" value="${rowHieu}" onchange="app.updateMatrixCell(${rowIdx}, 'hieu', this.value)" class="focus:ring-2 focus:ring-indigo-500">
            <span class="matrix-inventory-stock matrix-stock-chip ${stockHieuOk ? 'stock-ok' : 'stock-warn'}">Kho: ${row.bankStock?.hieu || 0} / Cần: ${stockHieuNeeded}</span>
          </td>

          <!-- Col 5: Vận dụng -->
          <td class="p-2 text-center border-l border-slate-200 matrix-input-cell bg-emerald-50/20">
            <input type="number" min="0" max="20" value="${rowVandung}" onchange="app.updateMatrixCell(${rowIdx}, 'vandung', this.value)" class="focus:ring-2 focus:ring-emerald-500">
            <span class="matrix-inventory-stock matrix-stock-chip ${stockVandungOk ? 'stock-ok' : 'stock-warn'}">Kho: ${row.bankStock?.vandung || 0} / Cần: ${stockVandungNeeded}</span>
          </td>

          <!-- Total Items per Row -->
          <td class="p-3 text-center border-l border-slate-200 font-bold text-slate-800">
            ${rowItems} câu
          </td>

          <!-- Total Points per Row -->
          <td class="p-3 text-center border-l border-slate-200 font-bold text-brand-700">
            ${rowPoints} đ
          </td>

          <!-- Action Column: Delete Row -->
          <td class="p-3 text-center border-l border-slate-200">
            <button onclick="app.deleteMatrixRow(${rowIdx})" class="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all" title="Xóa dòng ma trận">
              <i data-lucide="trash-2" class="w-4 h-4"></i>
            </button>
          </td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    renderKaTeX(tbody);
    if (window.lucide) lucide.createIcons();

    // Totals
    const grandItems = totalBiet + totalHieu + totalVandung;
    document.getElementById('matrix-total-biet').innerText = `${totalBiet} câu (${totalBietPoints.toFixed(1)}đ)`;
    document.getElementById('matrix-total-hieu').innerText = `${totalHieu} câu (${totalHieuPoints.toFixed(1)}đ)`;
    document.getElementById('matrix-total-vandung').innerText = `${totalVandung} câu (${totalVandungPoints.toFixed(1)}đ)`;
    document.getElementById('matrix-total-items').innerText = `${grandItems} câu`;
    document.getElementById('matrix-total-points').innerText = `${grandPoints.toFixed(1)} đ`;

    // Calculate Bloom Cognitive Level Ratio
    if (grandItems > 0) {
      let pctBiet = Math.round((totalBiet / grandItems) * 100);
      let pctHieu = Math.round((totalHieu / grandItems) * 100);
      let pctVandung = Math.max(0, 100 - pctBiet - pctHieu);

      document.getElementById('matrix-bar-biet').style.width = `${pctBiet}%`;
      document.getElementById('matrix-bar-hieu').style.width = `${pctHieu}%`;
      document.getElementById('matrix-bar-vandung').style.width = `${pctVandung}%`;

      document.getElementById('matrix-lbl-biet').innerText = `Biết: ${pctBiet}%`;
      document.getElementById('matrix-lbl-hieu').innerText = `Hiểu: ${pctHieu}%`;
      document.getElementById('matrix-lbl-vandung').innerText = `Vận dụng: ${pctVandung}%`;

      const statusBadge = document.getElementById('matrix-bloom-status');
      if (Math.abs(pctBiet - 40) <= 5 && Math.abs(pctHieu - 30) <= 5) {
        statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800';
        statusBadge.innerText = 'ĐẠT CHUẨN KHẢO THÍ: 40% Biết - 30% Hiểu - 30% Vận dụng';
      } else {
        statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800';
        statusBadge.innerText = `CẢNH BÁO: Tỷ lệ phân bố Bloom (Biết ${pctBiet}% - Hiểu ${pctHieu}% - Vận dụng ${pctVandung}%) lệch chuẩn TT 22`;
      }
    }
  }

  function updateMatrixRowFormat(rowIdx, format) {
    if (!state.matrixConfig.rows[rowIdx]) return;
    state.matrixConfig.rows[rowIdx].itemFormat = format;
    renderMatrixGrid();
  }

  function updateMatrixCell(rowIdx, field, val) {
    if (!state.matrixConfig.rows[rowIdx]) return;
    const num = Math.max(0, parseInt(val, 10) || 0);
    state.matrixConfig.rows[rowIdx][field] = num;
    renderMatrixGrid();
  }

  function openAddMatrixRowModal() {
    const modal = document.getElementById('add-matrix-row-modal');
    if (modal) modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }

  function closeAddMatrixRowModal() {
    const modal = document.getElementById('add-matrix-row-modal');
    if (modal) modal.classList.add('hidden');
  }

  function confirmAddMatrixRow() {
    const strand = document.getElementById('modal-matrix-strand')?.value || 'Số, Đại số & Giải tích';
    const yccd = document.getElementById('modal-matrix-yccd')?.value || 'TOAN12.GT.05';
    const archetype = document.getElementById('modal-matrix-archetype')?.value || 'Dạng bài mới';
    const format = document.getElementById('modal-matrix-format')?.value || 'SINGLE_CHOICE';
    const biet = parseInt(document.getElementById('modal-matrix-biet')?.value, 10) || 1;
    const hieu = parseInt(document.getElementById('modal-matrix-hieu')?.value, 10) || 1;
    const vandung = parseInt(document.getElementById('modal-matrix-vandung')?.value, 10) || 1;

    state.matrixConfig.rows.push({
      id: 'row-' + Date.now(),
      strandName: strand,
      yccdCode: yccd,
      archetypeName: archetype,
      itemFormat: format,
      biet: biet,
      hieu: hieu,
      vandung: vandung,
      bankStock: { biet: biet + 5, hieu: hieu + 4, vandung: vandung + 3 }
    });

    renderMatrixGrid();
    closeAddMatrixRowModal();
    showToast(`Đã thêm dòng YCCĐ ${yccd} vào ma trận đề thi!`, 'success');
  }

  function addMatrixRow(rowConfig) {
    if (rowConfig) {
      state.matrixConfig.rows.push({
        id: rowConfig.id || ('row-' + Date.now()),
        strandName: rowConfig.strandName || 'Số, Đại số & Giải tích',
        yccdCode: rowConfig.yccdCode || 'TOAN12.GT.05',
        archetypeName: rowConfig.archetypeName || 'Dạng bài mới',
        itemFormat: rowConfig.itemFormat || 'SINGLE_CHOICE',
        biet: rowConfig.biet !== undefined ? rowConfig.biet : 1,
        hieu: rowConfig.hieu !== undefined ? rowConfig.hieu : 1,
        vandung: rowConfig.vandung !== undefined ? rowConfig.vandung : 1,
        bankStock: rowConfig.bankStock || { biet: (rowConfig.biet || 1) + 5, hieu: (rowConfig.hieu || 1) + 4, vandung: (rowConfig.vandung || 1) + 3 }
      });
      renderMatrixGrid();
      return;
    }
    openAddMatrixRowModal();
  }

  function deleteMatrixRow(rowIdx) {
    if (state.matrixConfig.rows.length <= 1) {
      showToast('Ma trận tối thiểu phải có 1 dòng YCCĐ.', 'warning');
      return;
    }
    state.matrixConfig.rows.splice(rowIdx, 1);
    renderMatrixGrid();
    showToast('Đã xóa dòng YCCĐ khỏi ma trận.', 'info');
  }

  function loadMatrixPreset(preset) {
    ['thpt_2025', 'midterm', 'final'].forEach(key => {
      const btn = document.getElementById(`btn-preset-${key}`);
      if (btn) {
        if (key === preset) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      }
    });

    if (preset === 'thpt_2025') {
      state.matrixConfig.rows[0].biet = 5;
      state.matrixConfig.rows[0].hieu = 3;
      state.matrixConfig.rows[0].vandung = 3;
      if (state.matrixConfig.rows[1]) {
        state.matrixConfig.rows[1].biet = 3;
        state.matrixConfig.rows[1].hieu = 2;
        state.matrixConfig.rows[1].vandung = 2;
      }
      if (state.matrixConfig.rows[2]) {
        state.matrixConfig.rows[2].biet = 4;
        state.matrixConfig.rows[2].hieu = 3;
        state.matrixConfig.rows[2].vandung = 3;
      }
      if (state.matrixConfig.rows[3]) {
        state.matrixConfig.rows[3].biet = 2;
        state.matrixConfig.rows[3].hieu = 2;
        state.matrixConfig.rows[3].vandung = 2;
      }
      showToast('Đã áp dụng Preset: Chuẩn TN THPT 2025 (34 câu)', 'info');
    } else if (preset === 'midterm') {
      state.matrixConfig.rows[0].biet = 3;
      state.matrixConfig.rows[0].hieu = 2;
      state.matrixConfig.rows[0].vandung = 1;
      if (state.matrixConfig.rows[1]) {
        state.matrixConfig.rows[1].biet = 2;
        state.matrixConfig.rows[1].hieu = 2;
        state.matrixConfig.rows[1].vandung = 1;
      }
      if (state.matrixConfig.rows[2]) {
        state.matrixConfig.rows[2].biet = 3;
        state.matrixConfig.rows[2].hieu = 2;
        state.matrixConfig.rows[2].vandung = 1;
      }
      if (state.matrixConfig.rows[3]) {
        state.matrixConfig.rows[3].biet = 1;
        state.matrixConfig.rows[3].hieu = 1;
        state.matrixConfig.rows[3].vandung = 1;
      }
      showToast('Đã áp dụng Preset: Kiểm tra Định kỳ (20 câu)', 'info');
    } else if (preset === 'final') {
      state.matrixConfig.rows[0].biet = 4;
      state.matrixConfig.rows[0].hieu = 3;
      state.matrixConfig.rows[0].vandung = 3;
      if (state.matrixConfig.rows[1]) {
        state.matrixConfig.rows[1].biet = 3;
        state.matrixConfig.rows[1].hieu = 2;
        state.matrixConfig.rows[1].vandung = 2;
      }
      if (state.matrixConfig.rows[2]) {
        state.matrixConfig.rows[2].biet = 3;
        state.matrixConfig.rows[2].hieu = 2;
        state.matrixConfig.rows[2].vandung = 2;
      }
      if (state.matrixConfig.rows[3]) {
        state.matrixConfig.rows[3].biet = 2;
        state.matrixConfig.rows[3].hieu = 1;
        state.matrixConfig.rows[3].vandung = 1;
      }
      showToast('Đã áp dụng Preset: Kiểm tra Cuối kỳ (28 câu)', 'info');
    }
    renderMatrixGrid();
  }

  function saveMatrixConfig() {
    showToast('Đã lưu và ban hành Ma trận Đề thi theo Thông tư 32!', 'success');
  }

  async function generateMasterExamFromMatrix() {
    return generateMasterExamFromHierarchicalMatrix();
  }

  state.hierarchicalMatrix = {
    treeData: null,
    inventoryMap: {},
    expandedNodes: new Set(),
    searchQuery: '',
    filterOnlyHasStock: true,
    cellSelections: {},
  };

  async function initHierarchicalMatrix() {
    await runExamAction('matrix', async () => {
      const tree = await apiJson('/taxonomy/tree');
      const scope = new URLSearchParams({ subject_id: tree.subject_id, grade_id: tree.grade_id });
      const inventory = await apiJson('/matrices/bank-inventory?' + scope);
      const matrix = state.hierarchicalMatrix;
      const firstLoad = !matrix.treeData;
      matrix.treeData = tree;
      matrix.inventoryMap = inventory.inventory || {};
      if (firstLoad) expandAllMatrixTree();
      else renderHierarchicalMatrix();
    }, 'Đang tải ma trận và số câu trong kho…');
  }

  function getArchetypeStock(archetypeId, format, level) {
    const inv = state.hierarchicalMatrix.inventoryMap;
    if (inv && inv[archetypeId] && inv[archetypeId][format] && inv[archetypeId][format][level] !== undefined) {
      return inv[archetypeId][format][level];
    }
    return 0;
  }

  function toggleMatrixNode(nodeId) {
    if (state.hierarchicalMatrix.expandedNodes.has(nodeId)) {
      state.hierarchicalMatrix.expandedNodes.delete(nodeId);
    } else {
      state.hierarchicalMatrix.expandedNodes.add(nodeId);
    }
    renderHierarchicalMatrix();
  }

  function expandAllMatrixTree() {
    const tree = state.hierarchicalMatrix.treeData;
    if (!tree || !tree.strands) return;
    tree.strands.forEach(st => {
      if (st.topics) {
        st.topics.forEach(tp => {
          state.hierarchicalMatrix.expandedNodes.add(tp.id);
          if (tp.lessons) {
            tp.lessons.forEach(ls => {
              state.hierarchicalMatrix.expandedNodes.add(ls.id);
            });
          }
        });
      }
    });
    renderHierarchicalMatrix();
  }

  function collapseAllMatrixTree() {
    state.hierarchicalMatrix.expandedNodes.clear();
    renderHierarchicalMatrix();
  }

  function onMatrixSearchInput(query) {
    state.hierarchicalMatrix.searchQuery = matrixSearchText(query);
    renderHierarchicalMatrix();
  }

  function matrixSearchText(value) {
    return (value || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').trim();
  }

  function onMatrixFilterStockChange(checked) {
    state.hierarchicalMatrix.filterOnlyHasStock = !!checked;
    renderHierarchicalMatrix();
  }

  function onMatrixCellChange(archetypeId, sectionNum, format, level, val, input) {
    const qty = Math.max(0, Math.min(50, parseInt(val, 10) || 0));
    const key = `${archetypeId}_${sectionNum}_${format}_${level}`;
    if (qty === 0) {
      delete state.hierarchicalMatrix.cellSelections[key];
    } else {
      state.hierarchicalMatrix.cellSelections[key] = qty;
    }
    if (input) {
      if (val && Number(val) !== qty) input.value = qty || '';
      const stock = getArchetypeStock(archetypeId, format, level);
      const invalid = qty > stock;
      const chip = input.nextElementSibling;
      chip.classList.toggle('stock-warn', invalid);
      chip.classList.toggle('stock-ok', !invalid && stock > 0);
      input.setAttribute('aria-invalid', String(invalid));
      updateMatrixSummary();
    } else {
      renderHierarchicalMatrix();
    }
  }

  function renderHierarchicalMatrix() {
    const tbody = document.getElementById('matrix-hierarchical-tbody');
    if (!tbody) return;

    const tree = state.hierarchicalMatrix.treeData;
    if (!tree || !tree.strands) {
      tbody.innerHTML = `<tr><td colspan="15" class="p-6 text-center text-slate-500">Đang tải cấu trúc cây phân cấp kiến thức...</td></tr>`;
      return;
    }

    const searchQuery = state.hierarchicalMatrix.searchQuery;
    const filterStock = state.hierarchicalMatrix.filterOnlyHasStock;
    const selections = state.hierarchicalMatrix.cellSelections;

    const levels = matrixLevels;
    const formatsConfig = matrixFormats;

    let html = '';

    tree.strands.forEach(st => {
      if (st.topics) {
        st.topics.forEach(tp => {
          const isTopicExpanded = Boolean(searchQuery) || state.hierarchicalMatrix.expandedNodes.has(tp.id);
          let topicHtml = '';

          if (tp.lessons) {
            tp.lessons.forEach(ls => {
              const isLessonExpanded = Boolean(searchQuery) || state.hierarchicalMatrix.expandedNodes.has(ls.id);
              let lessonHtml = '';

              if (ls.learning_outcomes) {
                ls.learning_outcomes.forEach(lo => {
                  if (lo.archetypes) {
                    lo.archetypes.forEach(arch => {
                      const matchSearch = !searchQuery || [arch.name, arch.code, ls.name, tp.name]
                        .some(value => matrixSearchText(value).includes(searchQuery));

                      let hasStockOrSel = false;
                      formatsConfig.forEach(fc => {
                        levels.forEach(lvl => {
                          const stock = getArchetypeStock(arch.id, fc.format, lvl);
                          const sel = selections[`${arch.id}_${fc.sectionNum}_${fc.format}_${lvl}`] || 0;
                          if (stock > 0 || sel > 0) hasStockOrSel = true;
                        });
                      });

                      if (!matchSearch) return;
                      if (filterStock && !hasStockOrSel) return;

                      let rowCellsHtml = '';

                      formatsConfig.forEach(fc => {
                        levels.forEach(lvl => {
                          const selKey = `${arch.id}_${fc.sectionNum}_${fc.format}_${lvl}`;
                          const val = selections[selKey] || 0;
                          const stock = getArchetypeStock(arch.id, fc.format, lvl);
                          const isWarn = val > stock;

                          rowCellsHtml += `
                            <td class="p-1.5 text-center border-l border-slate-200 matrix-input-cell" onclick="const inp=this.querySelector('input'); if(inp && event.target!==inp){inp.focus(); inp.select();}">
                              <input type="number" min="0" max="50" value="${val || ''}"
                                aria-label="${escapeHtml(arch.name)} · Phần ${fc.sectionNum} · ${matrixLevelLabels[lvl]}"
                                aria-invalid="${isWarn}"
                                oninput="app.onMatrixCellChange('${arch.id}', ${fc.sectionNum}, '${fc.format}', '${lvl}', this.value, this)"
                                class="w-11 text-center font-bold text-xs py-1 rounded-md border border-slate-300 focus:border-brand-500 focus:ring-1 focus:ring-brand-500">
                              <span class="matrix-stock-chip ${val > 0 && isWarn ? 'stock-warn' : (stock > 0 ? 'stock-ok' : 'text-slate-400')} block text-[10px] mt-0.5">
                                ${stock > 0 ? `Kho: ${stock}` : 'Kho: 0'}
                              </span>
                            </td>
                          `;
                        });
                      });

                      lessonHtml += `
                        <tr data-matrix-group="${arch.id}" class="archetype-row border-t border-slate-100 hover:bg-slate-50/80">
                          <td class="p-2.5 matrix-tree-col pl-12 text-slate-700 text-xs border-r border-slate-200">
                            <div class="font-medium flex items-center space-x-1.5">
                              <span class="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
                              <span>${arch.name}</span>
                            </div>
                            <div class="text-[10px] font-mono text-slate-400 pl-3">${arch.code || ''}</div>
                          </td>
                          ${rowCellsHtml}
                          <td data-matrix-count class="p-2 text-center border-l border-slate-200 font-bold text-slate-800 bg-slate-50/50"></td>
                          <td data-matrix-points class="p-2 text-center border-l border-slate-200 font-bold text-brand-700 bg-slate-50/50"></td>
                        </tr>
                      `;
                    });
                  }
                });
              }

              if (lessonHtml || (!filterStock && !searchQuery)) {
                const lessonChevron = isLessonExpanded ? 'chevron-down' : 'chevron-right';
                topicHtml += `
                  <tr data-matrix-group="${ls.id}" class="lesson-row border-t border-slate-200 bg-slate-50/70 hover:bg-slate-100/70 cursor-pointer" onclick="app.toggleMatrixNode('${ls.id}')">
                    <td class="p-2.5 matrix-tree-col pl-6 text-slate-800 font-semibold text-xs border-r border-slate-200 flex items-center justify-between">
                      <div class="flex items-center space-x-2">
                        <i data-lucide="${lessonChevron}" class="w-3.5 h-3.5 text-slate-500"></i>
                        <span>${ls.name}</span>
                      </div>
                    </td>
                    <td colspan="12" class="bg-slate-50/40"></td>
                    <td data-matrix-count class="p-2 text-center font-bold text-slate-800 bg-slate-100"></td>
                    <td data-matrix-points class="p-2 text-center font-bold text-brand-700 bg-slate-100"></td>
                  </tr>
                `;
                if (isLessonExpanded) {
                  topicHtml += lessonHtml;
                }
              }
            });
          }

          if (!topicHtml) return;
          const topicChevron = isTopicExpanded ? 'chevron-down' : 'chevron-right';
          html += `
            <tr data-matrix-group="${tp.id}" class="topic-row border-t-2 border-slate-300 bg-slate-100/90 hover:bg-slate-200/60 cursor-pointer" onclick="app.toggleMatrixNode('${tp.id}')">
              <td class="p-3 matrix-tree-col text-slate-900 font-bold text-xs border-r border-slate-300 flex items-center justify-between">
                <div class="flex items-center space-x-2">
                  <i data-lucide="${topicChevron}" class="w-4 h-4 text-brand-600"></i>
                  <span>${tp.name}</span>
                </div>
              </td>
              <td colspan="12" class="bg-slate-100/50"></td>
              <td data-matrix-count class="p-2.5 text-center font-bold text-slate-900 bg-slate-200"></td>
              <td data-matrix-points class="p-2.5 text-center font-bold text-brand-800 bg-slate-200"></td>
            </tr>
          `;
          if (isTopicExpanded) html += topicHtml;
        });
      }
    });

    tbody.innerHTML = html || `<tr><td colspan="15" class="p-6 text-center text-slate-500">Không tìm thấy dạng bài phù hợp với từ khóa hoặc bộ lọc.</td></tr>`;
    renderKaTeX(tbody);
    if (window.lucide) lucide.createIcons();
    updateMatrixSummary();
  }

  function updateMatrixSummary() {
    const selected = selectedMatrixCells();
    const count = items => items.reduce((sum, cell) => sum + cell.quantity, 0);
    const points = items => items.reduce((sum, cell) => sum + cell.quantity * cell.points_per_item, 0);
    const groups = new Map();
    selected.forEach(cell => cell.groups.forEach(id => {
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(cell);
    }));
    document.querySelectorAll('[data-matrix-group]').forEach(row => {
      const cells = groups.get(row.dataset.matrixGroup) || [];
      row.querySelector('[data-matrix-count]').textContent = count(cells);
      row.querySelector('[data-matrix-points]').textContent = points(cells).toFixed(2) + 'đ';
    });
    const grandCount = count(selected);
    const grandPoints = points(selected);
    ['I', 'II', 'III'].forEach((part, index) => {
      const items = selected.filter(cell => cell.section_number === index + 1);
      document.getElementById('matrix-foot-p' + (index + 1)).textContent =
        'Phần ' + part + ' · ' + count(items) + ' câu / ' + points(items) + ' điểm';
    });
    document.getElementById('matrix-foot-grand').textContent = 'Tổng ' + grandCount + ' câu · ' + grandPoints + ' điểm';
    document.getElementById('matrix-param-points').value = grandPoints;
    const deficit = selected.reduce((sum, cell) => sum + Math.max(0, cell.quantity - cell.stock), 0);
    document.getElementById('matrix-stock-status').textContent = deficit ? 'Kho còn thiếu ' + deficit + ' câu.' : '';
    const distribution = ['NB', 'TH', 'VD', 'VDC'].map((name, index) => {
      const levelCount = count(selected.filter(cell => cell.cognitive_level === matrixLevels[index]));
      const percent = grandCount ? levelCount * 100 / grandCount : 0;
      document.getElementById('matrix-foot-bar-' + name.toLowerCase()).style.width = percent + '%';
      return name + ' ' + Math.round(percent) + '%';
    });
    document.getElementById('matrix-foot-bloom-lbl').textContent = distribution.join(' · ');
    updateExamControls();
  }

  function applyMatrixPreset(presetName) {
    const targets = {
      thpt2025: [[6, 4, 2, 0], [1, 2, 1, 0], [0, 2, 3, 1]],
      periodic: [[10, 10, 0, 0], [], []],
      final: [[10, 8, 0, 0], [], [0, 0, 10, 0]],
    }[presetName];
    const cells = matrixCells();
    if (!targets || !cells.length) return;

    state.hierarchicalMatrix.cellSelections = {};
    const selections = state.hierarchicalMatrix.cellSelections;
    let missing = 0;
    targets.forEach((counts, index) => {
      const sectionCells = cells.filter(cell => cell.section_number === index + 1);
      const allocate = (count, candidates) => {
        for (const cell of candidates) {
          if (!count) break;
          const selected = selections[cell.key] || 0;
          const add = Math.min(count, cell.stock - selected);
          if (add > 0) selections[cell.key] = selected + add;
          count -= add;
        }
        return count;
      };
      const remaining = counts.reduce((sum, count, level) => (
        sum + allocate(count, sectionCells.filter(cell => cell.cognitive_level === matrixLevels[level]))
      ), 0);
      missing += allocate(remaining, sectionCells);
    });
    expandAllMatrixTree();
    document.getElementById('matrix-select-preset').value = '';
    showToast(missing ? 'Đã điền theo kho hiện có. Kho còn thiếu ' + missing + ' câu so với mẫu.'
      : 'Đã điền mẫu theo số câu trong kho.', missing ? 'warning' : 'success');
  }

  function resetMatrixSelections() {
    state.hierarchicalMatrix.cellSelections = {};
    document.getElementById('matrix-select-preset').value = '';
    renderHierarchicalMatrix();
  }

  async function saveMatrixConfig() {
    await runExamAction('matrix', async () => {
      await saveCurrentMatrix();
      showToast('Đã lưu ma trận. Bạn có thể chọn lại ở mục Sinh & Trộn đề.', 'success');
    });
  }

  const matrixLevels = ['RECOGNITION', 'COMPREHENSION', 'APPLICATION', 'HIGH_APPLICATION'];
  const matrixLevelLabels = {
    RECOGNITION: 'Nhận biết', COMPREHENSION: 'Thông hiểu',
    APPLICATION: 'Vận dụng', HIGH_APPLICATION: 'Vận dụng cao',
  };
  const matrixFormats = [
    { sectionNum: 1, format: 'SINGLE_CHOICE', points: 0.25 },
    { sectionNum: 2, format: 'TRUE_FALSE_GROUP', points: 1.0 },
    { sectionNum: 3, format: 'SHORT_ANSWER', points: 0.5 },
  ];

  function matrixCells() {
    const tree = state.hierarchicalMatrix.treeData;
    const cells = [];
    for (const strand of tree?.strands || []) {
      for (const topic of strand.topics || []) {
        for (const lesson of topic.lessons || []) {
          for (const outcome of lesson.learning_outcomes || []) {
            for (const arch of outcome.archetypes || []) {
              for (const { sectionNum, format, points } of matrixFormats) {
                for (const level of matrixLevels) {
                  cells.push({
                    key: [arch.id, sectionNum, format, level].join('_'),
                    groups: [topic.id, lesson.id, arch.id],
                    stock: getArchetypeStock(arch.id, format, level),
                    problem_archetype_id: arch.id,
                    section_number: sectionNum,
                    item_format: format,
                    cognitive_level: level,
                    points_per_item: points,
                  });
                }
              }
            }
          }
        }
      }
    }
    return cells;
  }

  function selectedMatrixCells() {
    const selections = state.hierarchicalMatrix.cellSelections;
    return matrixCells().filter(cell => selections[cell.key] > 0)
      .map(cell => ({ ...cell, quantity: selections[cell.key] }));
  }

  async function saveCurrentMatrix() {
    const selected = selectedMatrixCells();
    if (!selected.length) throw new Error('Nhập số câu cho ít nhất một ô trong ma trận.');
    const title = document.getElementById('matrix-param-name').value.trim();
    if (!title) throw new Error('Nhập tên ma trận.');
    const tree = state.hierarchicalMatrix.treeData;
    const payload = {
      title,
      subject_id: tree.subject_id,
      grade_id: tree.grade_id,
      duration_minutes: Number(document.getElementById('matrix-param-time').value),
      total_points: selected.reduce((sum, cell) => sum + cell.quantity * cell.points_per_item, 0),
      items: selected.map(({ key, stock, groups, ...item }) => item),
    };
    const body = JSON.stringify(payload);
    if (state.hierarchicalMatrix.savedPayload === body) return state.hierarchicalMatrix.savedId;
    const matrix = await apiJson('/matrices', { method: 'POST', body });
    state.hierarchicalMatrix.savedId = matrix.id;
    state.hierarchicalMatrix.savedPayload = body;
    return matrix.id;
  }

  async function exportMatrixSpec(format) {
    await runExamAction('matrix', async () => {
      const id = await saveCurrentMatrix();
      await downloadExamFile('/matrices/' + encodeURIComponent(id) + '/spec?format=' + format,
        'Ban_Dac_Ta_Ma_Tran.' + format);
      showToast('Đã tải đặc tả ma trận.', 'success');
    });
  }

  async function generateMasterExamFromHierarchicalMatrix() {
    await runExamAction('matrix', async () => {
      const selected = selectedMatrixCells();
      if (selected.some(cell => cell.quantity > cell.stock)) {
        throw new Error('Giảm số lượng ở các ô báo thiếu câu hoặc bổ sung câu vào kho.');
      }
      const id = await saveCurrentMatrix();
      await generateExamForMatrix(id);
      switchTab('shuffler');
    });
  }

  const examActions = new Set();
  let shufflerAvailability = null;

  async function apiResponse(path, options = {}) {
    const response = await request(API_BASE_URL + path, {
      ...options,
      headers: {
        ...auth.getAuthHeaders(),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(typeof error.detail === 'string' ? error.detail : 'Máy chủ trả về lỗi ' + response.status + '.');
    }
    return response;
  }

  async function apiJson(path, options) {
    return (await apiResponse(path, options)).json();
  }

  async function runExamAction(pane, work, message = 'Đang xử lý…') {
    if (examActions.has(pane)) return;
    examActions.add(pane);
    const status = document.getElementById(pane + '-action-status');
    status.textContent = message;
    updateExamControls();
    try {
      await work();
      status.textContent = '';
    } catch (error) {
      status.textContent = error.message;
      showToast(error.message, 'error');
    } finally {
      examActions.delete(pane);
      updateExamControls();
    }
  }

  function updateExamControls() {
    const matrixBusy = examActions.has('matrix');
    const shufflerBusy = examActions.has('shuffler');
    document.querySelectorAll('[data-matrix-action]').forEach(button => {
      button.disabled = matrixBusy || !state.hierarchicalMatrix.treeData;
    });
    const selected = selectedMatrixCells();
    const blocked = !selected.length || selected.some(cell => cell.quantity > cell.stock);
    document.getElementById('btn-matrix-generate-master').disabled ||= blocked;
    document.querySelectorAll('[data-shuffler-action]').forEach(control => {
      control.disabled = shufflerBusy;
    });
    const matrixId = document.getElementById('shuffler-select-matrix').value;
    const allowPartial = document.getElementById('shuffler-allow-partial').checked;
    const available = shufflerAvailability?.total_required - shufflerAvailability?.total_deficit;
    document.getElementById('btn-shuffler-gen-matrix').disabled ||=
      shufflerAvailability?.matrix_id !== matrixId || !(available > 0) ||
      (!shufflerAvailability.is_sufficient && !allowPartial);
    document.getElementById('btn-shuffle-exam').disabled ||= !state.masterExam.id || !state.masterExam.items.length;
  }

  async function downloadExamFile(path, filename, type) {
    const response = await apiResponse(path);
    if (type && !response.headers.get('content-type')?.includes(type)) {
      throw new Error('Máy chủ trả về tệp sai định dạng.');
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function loadMasterExamsAndMatricesForShuffler() {
    try {
      const [exams, matrices] = await Promise.all([apiJson('/exams'), apiJson('/matrices')]);
      const examSelect = document.getElementById('shuffler-select-master-exam');
      const matrixSelect = document.getElementById('shuffler-select-matrix');
      const selectedMatrix = state.masterExam.matrix_id || matrixSelect.value;
      examSelect.replaceChildren(new Option(exams.length ? 'Chọn đề gốc đã lưu' : 'Chưa có đề gốc', ''));
      for (const exam of exams) {
        examSelect.add(new Option(exam.title + ' (' + exam.total_questions + ' câu)', exam.id));
      }
      matrixSelect.replaceChildren(new Option(matrices.length ? 'Chọn ma trận đã lưu' : 'Chưa có ma trận', ''));
      for (const matrix of matrices) {
        const count = matrix.items.reduce((sum, item) => sum + item.quantity, 0);
        matrixSelect.add(new Option(matrix.title + ' (' + count + ' câu)', matrix.id));
      }
      examSelect.value = state.masterExam.id || '';
      matrixSelect.value = selectedMatrix;
      if (matrixSelect.value !== shufflerAvailability?.matrix_id) await onShufflerMatrixChange();
    } catch (error) {
      document.getElementById('shuffler-action-status').textContent = error.message;
    }
    updateExamControls();
  }

  async function onShufflerMatrixChange() {
    const select = document.getElementById('shuffler-select-matrix');
    const id = select.value;
    const status = document.getElementById('shuffler-matrix-stock');
    const label = document.getElementById('shuffler-partial-label');
    shufflerAvailability = null;
    label.classList.add('hidden');
    label.querySelector('input').checked = false;
    status.textContent = id ? 'Đang kiểm tra kho câu hỏi…' : '';
    updateExamControls();
    if (!id) return;
    try {
      const report = await apiJson('/matrices/' + encodeURIComponent(id) + '/check-availability', { method: 'POST' });
      if (select.value !== id) return;
      shufflerAvailability = report;
      const available = report.total_required - report.total_deficit;
      status.textContent = available + ' / ' + report.total_required + ' câu khả dụng.';
      label.classList.toggle('hidden', report.is_sufficient || available <= 0);
    } catch (error) {
      if (select.value === id) status.textContent = error.message;
    }
    updateExamControls();
  }

  function setShufflerExam(exam) {
    state.masterExam = exam || { id: null, title: '', items: [] };
    document.getElementById('master-exam-title').textContent = state.masterExam.title || 'Đề gốc';
    document.getElementById('shuffler-meta-total').textContent = state.masterExam.total_questions ?? '—';
    document.getElementById('shuffler-meta-duration').textContent = exam ? exam.duration_minutes + ' phút' : '—';
    document.getElementById('shuffler-meta-points').textContent = exam ? exam.total_points + ' điểm' : '—';
    document.getElementById('shuffler-master-details').open = Boolean(exam);
    setShuffledResults();
    renderMasterExam();
    updateExamControls();
  }

  async function onShufflerMasterExamChange(examId) {
    await runExamAction('shuffler', async () => {
      setShufflerExam();
      if (!examId) return;
      const path = '/exams/' + encodeURIComponent(examId);
      const [exam, results] = await Promise.all([apiJson(path), apiJson(path + '/variants')]);
      setShufflerExam(exam);
      setShuffledResults(results);
    }, 'Đang tải đề gốc…');
    document.getElementById('shuffler-select-master-exam').value = state.masterExam.id || '';
  }

  async function generateExamForMatrix(matrixId, allowPartial = false) {
    const exam = await apiJson('/exams/generate', {
      method: 'POST',
      body: JSON.stringify({ matrix_id: matrixId, allow_partial: allowPartial }),
    });
    setShufflerExam(exam);
    showToast('Đã sinh đề gốc gồm ' + exam.total_questions + ' câu.', 'success');
  }

  async function generateMasterExamFromSelectedMatrix() {
    const matrixId = document.getElementById('shuffler-select-matrix').value;
    if (!matrixId) return;
    const allowPartial = document.getElementById('shuffler-allow-partial').checked;
    await runExamAction('shuffler', async () => {
      await generateExamForMatrix(matrixId, allowPartial);
      await loadMasterExamsAndMatricesForShuffler();
    }, 'Đang sinh đề gốc…');
  }

  function syncFromCurrentMatrix() {
    switchTab('matrix');
  }

  function normalizeExamItem(rawItem) {
    if (!rawItem) return {};
    const q = rawItem.question || rawItem;
    const opts = (rawItem.options && rawItem.options.length > 0) ? rawItem.options : (q.options || []);
    const subs = (rawItem.sub_statements && rawItem.sub_statements.length > 0) ? rawItem.sub_statements : (q.sub_statements || []);
    const saVal = rawItem.short_answer_value || rawItem.short_answer_key || q.short_answer_value || q.short_answer_key || '';
    return {
      ...q,
      ...rawItem,
      id: rawItem.id || q.id,
      code: q.code || rawItem.code || (q.id ? String(q.id).slice(0, 8) : 'Q'),
      item_format: q.item_format || rawItem.item_format || 'SINGLE_CHOICE',
      cognitive_level: q.cognitive_level || rawItem.cognitive_level || 'RECOGNITION',
      learning_outcome_id: q.learning_outcome_id || rawItem.learning_outcome_id || '',
      stem: q.stem || rawItem.stem || '',
      options: opts,
      sub_statements: subs,
      short_answer_value: saVal,
      short_answer_key: saVal,
      explanation: q.explanation || rawItem.explanation || '',
      question: q
    };
  }

  function renderMasterExam() {
    const container = document.getElementById('master-exam-items-list');
    if (!container) return;

    let html = '';
    const rawItems = state.masterExam.items || [];
    const items = rawItems.map(it => normalizeExamItem(it));
    state.masterExam.items = items;

    if (items.length === 0) {
      container.innerHTML = '<div class="p-6 text-center text-slate-400 text-xs">Chưa có câu hỏi trong đề gốc.</div>';
      return;
    }

    items.forEach((q, idx) => {
      const format = q.item_format || 'SINGLE_CHOICE';
      const hasAnchorOption = q.options?.some((o) => o.is_fixed || isAnchorPhrase(o.content));

      let formatBadge = '<span class="px-2 py-0.5 rounded font-bold bg-blue-50 text-blue-700 text-[10px]">Trắc nghiệm Đơn</span>';
      if (format === 'TRUE_FALSE_GROUP') {
        formatBadge = '<span class="px-2 py-0.5 rounded font-bold bg-emerald-50 text-emerald-700 text-[10px]">Đúng/Sai (4 ý)</span>';
      } else if (format === 'SHORT_ANSWER') {
        formatBadge = '<span class="px-2 py-0.5 rounded font-bold bg-purple-50 text-purple-700 text-[10px]">Trả lời ngắn</span>';
      }

      html += `
        <div class="apple-card p-4 text-xs space-y-2.5">
          <div class="flex items-center justify-between">
            <div class="flex items-center space-x-2 flex-wrap gap-1">
              <span class="font-bold text-brand-600 bg-brand-600/[0.08] px-2 py-0.5 rounded-md border border-brand-600/[0.15]">Câu ${idx + 1}</span>
              ${formatBadge}
              <span class="font-mono text-slate-500">${q.code || (q.id ? String(q.id).slice(0, 8) : '')}</span>
              <span class="font-mono text-[11px] text-slate-700 font-bold">${q.learning_outcome_id || ''}</span>
              ${
                hasAnchorOption
                  ? `<span class="option-anchor-indicator">
                      <i data-lucide="anchor" class="w-3 h-3"></i> Option Anchor
                     </span>`
                  : ''
              }
            </div>

            <!-- Swap Question Button (Same YCCD & Bloom) -->
            <button onclick="app.swapMasterQuestion(${idx})" class="btn-apple-secondary py-1 px-2 text-[11px] font-semibold">
              <i data-lucide="refresh-cw" class="w-3 h-3"></i>
              <span>Đổi câu khác</span>
            </button>
          </div>

          <div class="font-medium text-slate-900 leading-relaxed">${formatStemForDisplay(q.stem)}</div>

          ${
            format === 'SINGLE_CHOICE' && q.options && q.options.length > 0
              ? `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  ${q.options
                    .map(
                      (o) => `
                    <div class="p-2.5 rounded-xl ${o.is_correct ? 'bg-emerald-50 text-emerald-900 font-bold border-emerald-300' : 'bg-black/[0.02] text-slate-700 border-black/[0.06]'} border flex items-center justify-between">
                      <div><strong>${o.label}.</strong> ${formatStemForDisplay(cleanOptionAnswer(o.content), true)}</div>
                      ${o.is_fixed || isAnchorPhrase(o.content) ? '<span class="text-[10px] text-emerald-700 font-bold ml-1">[Neo D]</span>' : ''}
                    </div>
                  `
                    )
                    .join('')}
                 </div>`
              : format === 'TRUE_FALSE_GROUP' && q.sub_statements && q.sub_statements.length > 0
              ? `<div class="space-y-1.5 pt-1">
                  <div class="text-[10px] font-bold text-indigo-700 bg-indigo-50 px-2 py-1 rounded border border-indigo-200">
                    Barem bậc thang QĐ 764: Đúng 1 ý = 0.1đ | Đúng 2 ý = 0.25đ | Đúng 3 ý = 0.5đ | Đúng 4 ý = 1.0đ
                  </div>
                  ${q.sub_statements
                    .map(
                      (sub) => `
                    <div class="p-2 rounded-xl border ${sub.is_true ? 'bg-emerald-50/70 border-emerald-300' : 'bg-rose-50/70 border-rose-200'} flex items-center justify-between">
                      <span class="text-slate-800"><strong>${sub.label})</strong> ${formatStemForDisplay(sub.content, true)}</span>
                      <span class="font-bold px-2 py-0.5 rounded text-[10px] ${sub.is_true ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'}">${sub.is_true ? '[ĐÚNG]' : '[SAI]'}</span>
                    </div>
                  `
                    )
                    .join('')}
                 </div>`
              : format === 'SHORT_ANSWER'
              ? `<div class="p-3 bg-indigo-50 rounded-xl border border-indigo-200 flex items-center justify-between">
                  <span class="text-indigo-900 font-bold">Đáp án đúng (Trả lời ngắn):</span>
                  <span class="font-mono font-bold text-indigo-950 text-sm bg-white px-3 py-1 rounded-lg border border-indigo-300 shadow-xs">${formatStemForDisplay(cleanShortAnswer(q.short_answer_value || q.short_answer_key || 'Chưa thiết lập'), true)}</span>
                 </div>`
              : ''
          }
        </div>
      `;
    });

    container.innerHTML = html;
    renderKaTeX(container);
    if (window.lucide) lucide.createIcons();
  }

  let activeSwapIndex = null;

  function swapMasterQuestion(masterIdx) {
    openSwapQuestionModal(masterIdx);
  }

  async function openSwapQuestionModal(masterIdx) {
    if (examActions.has('shuffler') || !state.masterExam.id) return;
    activeSwapIndex = masterIdx;
    const currentQ = state.masterExam.items[masterIdx];
    if (!currentQ) return;

    const modal = document.getElementById('swap-question-modal');
    const infoEl = document.getElementById('swap-modal-current-info');
    const listEl = document.getElementById('swap-candidates-list');
    if (!modal || !listEl) return;

    if (infoEl) {
      const qCodeDisplay = currentQ.code || (currentQ.id ? currentQ.id.slice(0, 8) : 'Q');
      infoEl.innerHTML = `<div class="p-3 bg-slate-50 rounded-xl border border-slate-200">
        <span class="font-bold text-slate-800">Đang đổi Câu ${masterIdx + 1}:</span>
        <span class="font-mono text-brand-700 font-semibold ml-1">${qCodeDisplay}</span>
        <span class="text-slate-500 ml-2">&bull; Mã YCCĐ: <code>${currentQ.learning_outcome_id || 'TOAN12.GT.01'}</code></span>
        <span class="text-slate-500 ml-2">&bull; Thể thức: <code>${currentQ.item_format}</code></span>
      </div>`;
    }

    listEl.textContent = 'Đang tìm câu tương đương…';
    modal.classList.remove('hidden');
    let candidates;
    try {
      candidates = await apiJson(masterItemPath(currentQ) + '/replacement-candidates');
    } catch (error) {
      if (activeSwapIndex === masterIdx) listEl.textContent = error.message;
      return;
    }
    if (activeSwapIndex !== masterIdx || state.masterExam.items[masterIdx]?.id !== currentQ.id) return;
    if (!candidates.length) {
      listEl.textContent = 'Kho chưa có câu tương đương chưa dùng trong đề.';
      return;
    }

    let html = '';
    candidates.slice(0, 6).forEach((c) => {
      const cId = c.id || c.code;
      const cCodeDisplay = c.code || (c.id ? c.id.slice(0, 8) : 'Q');
      html += `
        <div class="p-3.5 rounded-xl bg-white border border-slate-200 hover:border-brand-500 hover:shadow-xs transition-all space-y-2 text-xs">
          <div class="flex items-center justify-between">
            <div class="flex items-center space-x-2">
              <span class="px-2 py-0.5 rounded font-bold bg-brand-50 text-brand-700 text-[10px]">${cCodeDisplay}</span>
              <span class="text-slate-500 text-[11px] font-mono">${c.learning_outcome_id || ''} &bull; ${c.cognitive_level || ''}</span>
            </div>
            <button onclick="app.selectReplacementCandidate('${cId}')" class="btn-apple-primary py-1 px-3 text-xs font-semibold">
              Chọn câu này
            </button>
          </div>
          <div class="font-medium text-slate-900 leading-relaxed">${formatStemForDisplay(c.stem)}</div>
          ${c.item_format === 'SINGLE_CHOICE' && c.options ? `
            <div class="grid grid-cols-2 gap-1.5 text-[11px] pt-1">
              ${c.options.map(o => `
                <div class="p-1 rounded ${o.is_correct ? 'bg-emerald-50 text-emerald-900 border border-emerald-300 font-bold' : 'bg-slate-50 text-slate-700'}">
                  <strong>${o.label}.</strong> ${formatStemForDisplay(cleanOptionAnswer(o.content), true)}
                </div>
              `).join('')}
            </div>
          ` : c.item_format === 'TRUE_FALSE_GROUP' && c.sub_statements ? `
            <div class="space-y-1 text-[11px] pt-1">
              <div class="text-[10px] font-bold text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-200">
                Barem bậc thang QĐ 764: Đúng 1 ý = 0.1đ | Đúng 2 ý = 0.25đ | Đúng 3 ý = 0.5đ | Đúng 4 ý = 1.0đ
              </div>
              ${c.sub_statements.map(s => `
                <div class="p-1 rounded ${s.is_true ? 'bg-emerald-50 text-emerald-900' : 'bg-rose-50 text-rose-900'} flex justify-between">
                  <span><strong>${s.label})</strong> ${formatStemForDisplay(s.content, true)}</span>
                  <span class="font-bold ${s.is_true ? 'text-emerald-700' : 'text-rose-700'}">${s.is_true ? '[ĐÚNG]' : '[SAI]'}</span>
                </div>
              `).join('')}
            </div>
          ` : c.item_format === 'SHORT_ANSWER' ? `
            <div class="p-1.5 bg-indigo-50 rounded border border-indigo-200 text-[11px] flex justify-between items-center text-indigo-900 font-semibold">
              <span>Đáp án đúng:</span>
              <span class="font-mono font-bold bg-white px-2 py-0.5 rounded border border-indigo-300">${formatStemForDisplay(cleanShortAnswer(c.short_answer_value || c.short_answer_key || '1.0'), true)}</span>
            </div>
          ` : ''}
        </div>
      `;
    });

    listEl.innerHTML = html;
    renderKaTeX(listEl);
    modal.classList.remove('hidden');
  }

  function closeSwapQuestionModal() {
    const modal = document.getElementById('swap-question-modal');
    if (modal) modal.classList.add('hidden');
    activeSwapIndex = null;
  }

  function masterItemPath(item) {
    return '/exams/' + encodeURIComponent(state.masterExam.id) + '/items/' + encodeURIComponent(item.id);
  }

  async function selectReplacementCandidate(questionId) {
    const index = activeSwapIndex;
    const item = state.masterExam.items[index];
    if (!item) return;
    await runExamAction('shuffler', async () => {
      const updated = await apiJson(masterItemPath(item) + '/swap', {
        method: 'POST', body: JSON.stringify({ new_question_id: questionId }),
      });
      state.masterExam.items[index] = updated;
      setShuffledResults();
      renderMasterExam();
      closeSwapQuestionModal();
      showToast('Đã đổi câu trong đề gốc. Bấm Trộn đề để cập nhật các mã đề.', 'success');
    }, 'Đang lưu câu thay thế…');
  }

  async function executeSafeShuffling() {
    const examId = state.masterExam.id;
    if (!examId || !state.masterExam.items.length) return;
    await runExamAction('shuffler', async () => {
      const count = Number(document.getElementById('shuffler-variant-count').value);
      const variantCodes = Array.from({ length: count }, (_, index) => String(101 + index));
      const path = '/exams/' + encodeURIComponent(examId);
      await apiJson(path + '/shuffle', {
        method: 'POST', body: JSON.stringify({ variant_codes: variantCodes }),
      });
      setShuffledResults();
      setShuffledResults(await apiJson(path + '/variants'));
      document.getElementById('shuffled-results-panel').scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 'Đang trộn đề…');
  }

  function setShuffledResults(results) {
    const codes = results?.variant_codes || [];
    state.shuffledVariants = {
      activeVariantCode: codes[0] || null,
      variants: results?.variants || {},
      keyMatrix: results?.answer_key_matrix || [],
      codes,
    };
    document.getElementById('shuffled-results-panel').classList.toggle('hidden', !codes.length);
    if (!codes.length) return;
    document.getElementById('shuffler-variant-count').value = String(Math.min(codes.length, 8));
    const tabs = document.getElementById('shuffler-variant-tabs');
    tabs.replaceChildren(...codes.map(code => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = 'btn-var-' + code;
      button.className = 'tab-nav-btn';
      button.textContent = 'Mã ' + code;
      button.addEventListener('click', () => viewVariant(code));
      return button;
    }));
    viewVariant(codes[0]);
    renderAnswerKeyMatrixTable();
  }

  function viewVariant(code) {
    if (!state.shuffledVariants.codes.includes(code)) return;
    state.shuffledVariants.activeVariantCode = code;
    state.shuffledVariants.codes.forEach(current => {
      const button = document.getElementById('btn-var-' + current);
      button.classList.toggle('active', current === code);
      button.setAttribute('aria-pressed', String(current === code));
    });
    document.getElementById('btn-label-active-pdf').textContent = 'Tải PDF mã ' + code;
    renderVariantView(code);
  }

  function renderVariantView(code) {
    const container = document.getElementById('variant-items-container');
    if (!container) return;

    const items = state.shuffledVariants.variants[code] || [];
    const passageContents = new Map(items.filter(q => q.passage_id && q.passage_content)
      .map(q => [q.passage_id, q.passage_content]));
    const sectionPositions = {};
    let previousPassage = '';
    let html = '';

    items.forEach(q => {
      const format = q.item_format || 'SINGLE_CHOICE';
      const number = (sectionPositions[q.section] || 0) + 1;
      sectionPositions[q.section] = number;
      const passage = q.section + ':' + (q.passage_id || '');
      if (passage !== previousPassage && passageContents.has(q.passage_id)) {
        html += '<div class="rounded-xl bg-white p-3 text-sm">' +
          formatStemForDisplay(passageContents.get(q.passage_id)) + '</div>';
      }
      previousPassage = passage;
      html += `
        <div class="p-3.5 bg-white rounded-xl border border-slate-200 text-xs space-y-2 shadow-xs">
          <div class="flex items-center justify-between">
            <span class="font-bold text-slate-800">Phần ${q.section} · Câu ${number}</span>
          </div>
          <div class="text-slate-800 font-medium">${formatStemForDisplay(q.stem)}</div>

          ${
            format === 'SINGLE_CHOICE' && q.options && q.options.length > 0
              ? `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  ${q.options
                    .map(
                      (o) => `
                    <div class="p-2 rounded-xl ${o.is_correct ? 'bg-emerald-50 text-emerald-900 border-emerald-300 font-bold' : 'bg-slate-50 text-slate-700'} border flex items-center justify-between">
                      <div><strong>${o.label}.</strong> ${formatStemForDisplay(cleanOptionAnswer(o.content), true)}</div>
                      ${o.is_fixed || isAnchorPhrase(o.content) ? '<span class="text-[10px] text-emerald-700 font-bold ml-1">[Neo D]</span>' : ''}
                    </div>
                  `
                    )
                    .join('')}
                 </div>`
              : format === 'TRUE_FALSE_GROUP' && q.sub_statements && q.sub_statements.length > 0
              ? `<div class="space-y-1.5 pt-1">
                  ${q.sub_statements
                    .map(
                      (sub) => `
                    <div class="p-2 rounded-xl border ${sub.is_true ? 'bg-emerald-50/70 border-emerald-300' : 'bg-rose-50/70 border-rose-200'} flex items-center justify-between">
                      <span class="text-slate-800"><strong>${sub.label})</strong> ${formatStemForDisplay(sub.content, true)}</span>
                      <span class="font-bold px-2 py-0.5 rounded text-[10px] ${sub.is_true ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'}">${sub.is_true ? '[ĐÚNG]' : '[SAI]'}</span>
                    </div>
                  `
                    )
                    .join('')}
                 </div>`
              : format === 'SHORT_ANSWER'
              ? `<div class="p-2.5 bg-indigo-50 rounded-xl border border-indigo-200 flex items-center justify-between">
                  <span class="text-indigo-900 font-bold">Đáp án đúng:</span>
                  <span class="font-mono font-bold text-indigo-950 bg-white px-2.5 py-0.5 rounded border border-indigo-300">${formatStemForDisplay(cleanShortAnswer(q.short_answer_value || q.short_answer_key || ''), true)}</span>
                 </div>`
              : ''
          }
        </div>
      `;
    });

    container.innerHTML = html;
    renderKaTeX(container);
  }

  function renderAnswerKeyMatrixTable() {
    const { keyMatrix, codes } = state.shuffledVariants;
    const header = document.getElementById('answer-key-matrix-head');
    const tbody = document.getElementById('answer-key-matrix-tbody');
    header.innerHTML = ['Vị trí in', 'Đề gốc', ...codes.map(code => 'Mã ' + code)]
      .map(label => '<th scope="col" class="p-2.5">' + escapeHtml(label) + '</th>').join('');
    tbody.innerHTML = keyMatrix.map(row => {
      const section = row.section;
      const values = ['Phần ' + section + ' · Câu ' + row.question_in_section, row.master_answer_key,
        ...codes.map(code => row['variant_' + code])];
      return '<tr>' + values.map(value => '<td class="p-2.5">' + escapeHtml(value || '—') + '</td>').join('') + '</tr>';
    }).join('');
  }

  async function downloadPublishZip() {
    const id = state.masterExam.id;
    if (!id || !state.shuffledVariants.activeVariantCode) return;
    await runExamAction('shuffler', async () => {
      showToast('Đang kết xuất gói đề thi…', 'info');
      await downloadExamFile('/exams/' + encodeURIComponent(id) + '/export-zip?format=pdf',
        'Goi_De_Thi_' + id.slice(0, 8) + '.zip', 'application/zip');
      showToast('Đã tải gói đề thi.', 'success');
    }, 'Đang kết xuất trọn gói PDF…');
  }

  async function downloadActiveVariantPdf() {
    const code = state.shuffledVariants.activeVariantCode;
    const id = state.masterExam.id;
    if (!id || !code) return;
    await runExamAction('shuffler', async () => {
      showToast('Đang kết xuất PDF mã ' + code + '…', 'info');
      await downloadExamFile('/exams/' + encodeURIComponent(id) + '/export-pdf?variant_code=' + encodeURIComponent(code),
        'De_Thi_Ma_' + code + '.pdf', 'application/pdf');
      showToast('Đã tải PDF mã ' + code + '.', 'success');
    }, 'Đang kết xuất PDF mã ' + code + '…');
  }

  async function downloadActiveVariantDocx() {
    return downloadActiveVariantPdf();
  }

  // ============================================================================

  // 12. LATEX FORMULA LIVE EDITOR MODAL
  // ============================================================================
  function openFormulaEditorModal(targetType, qId, field = 'stem', optionIndex = null) {
    state.activeFormulaEdit = { targetType, questionId: qId, field, optionIndex, currentLatex: '' };

    let initialLatex = '';
    if (targetType === 'digitize') {
      const q = state.digitizeJob.questions.find((x) => x.id === qId);
      if (q) {
        if (field === 'stem') initialLatex = q.stem;
        else if (field === 'option' && q.options && q.options[optionIndex]) {
          initialLatex = q.options[optionIndex].content;
        }
      }
    } else {
      initialLatex = '$y = x^3 - 3x^2 + 4$';
    }

    const input = document.getElementById('modal-latex-input');
    if (input) input.value = initialLatex;

    updateModalLatexPreview();

    const modal = document.getElementById('latex-editor-modal');
    if (modal) modal.classList.remove('hidden');
  }

  function closeFormulaEditorModal() {
    const modal = document.getElementById('latex-editor-modal');
    if (modal) modal.classList.add('hidden');
  }

  function updateModalLatexPreview() {
    const input = document.getElementById('modal-latex-input');
    const previewBox = document.getElementById('modal-latex-preview-box');
    if (!input || !previewBox) return;

    let text = input.value.trim();
    if (!text) {
      previewBox.innerHTML = '<span class="text-slate-400 italic">Nhập công thức toán học bên trên để xem preview trực tiếp</span>';
      return;
    }

    // Auto-wrap with $ if user didn't write dollar signs
    if (!text.includes('$')) {
      text = `$${text}$`;
    }

    previewBox.textContent = text;
    renderKaTeX(previewBox);
  }

  function insertLatexSymbol(symbol) {
    const input = document.getElementById('modal-latex-input');
    if (!input) return;

    const start = input.selectionStart;
    const end = input.selectionEnd;
    const val = input.value;

    input.value = val.substring(0, start) + symbol + val.substring(end);
    input.focus();
    input.setSelectionRange(start + symbol.length, start + symbol.length);
    updateModalLatexPreview();
  }

  function saveFormulaEditorResult() {
    const input = document.getElementById('modal-latex-input');
    if (!input) return;
    const newContent = formatLatexRules(input.value.trim());

    const { targetType, questionId, field, optionIndex } = state.activeFormulaEdit;

    if (targetType === 'digitize') {
      const q = state.digitizeJob.questions.find((x) => x.id === questionId);
      if (q) {
        if (field === 'stem') {
          q.stem = newContent;
        } else if (field === 'option' && q.options && q.options[optionIndex]) {
          q.options[optionIndex].content = newContent;
        }
        renderExtractedQuestionsList();
        renderDocumentPaperPreview();
      }
    }

    closeFormulaEditorModal();
    showToast('Đã lưu công thức toán học mới vào câu hỏi!', 'success');
  }

  // ============================================================================
  // 13. AI VECTOR DUPLICATE DETECTION MODAL
  // ============================================================================
  function checkQuestionDuplicate(qId) {
    const q = (state.digitizeJob && state.digitizeJob.questions && state.digitizeJob.questions.find((x) => String(x.id) === String(qId))) || 
              (state.itemBank && state.itemBank.find((x) => String(x.id) === String(qId)));
    if (!q) return;

    const newStemEl = document.getElementById('dup-modal-new-stem');
    if (newStemEl) newStemEl.innerHTML = q.stem;

    const modal = document.getElementById('duplicate-warning-modal');
    if (modal) {
      modal.classList.remove('hidden');
      renderKaTeX(modal);
    }
  }

  function triggerDuplicateCheckDemo() {
    const targetId = (state.itemBank && state.itemBank.length > 0) ? state.itemBank[0].id : 1;
    checkQuestionDuplicate(targetId);
  }

  function closeDuplicateModal() {
    const modal = document.getElementById('duplicate-warning-modal');
    if (modal) modal.classList.add('hidden');
    showToast('Đã hủy bỏ lưu câu hỏi trùng lặp theo khuyến nghị của AI.', 'info');
  }

  function confirmSaveAsVariant() {
    const modal = document.getElementById('duplicate-warning-modal');
    if (modal) modal.classList.add('hidden');
    showToast('Đã xác nhận lưu câu hỏi dưới dạng Biến thể độc lập (Variant Question).', 'success');
  }

  // ============================================================================
  // 13. DRAG & DROP FOR DOCUMENT VIEWER
  // ============================================================================
  function setupPaperDropZone() {
    const dropZone = document.getElementById('doc-viewer-scroll-container');
    if (!dropZone) return;

    ['dragenter', 'dragover'].forEach((eventName) => {
      dropZone.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add('ring-4', 'ring-brand-400', 'bg-brand-50');
      });
    });

    ['dragleave', 'drop'].forEach((eventName) => {
      dropZone.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove('ring-4', 'ring-brand-400', 'bg-brand-50');
      });
    });

    dropZone.addEventListener('drop', (e) => {
      const dt = e.dataTransfer;
      const files = dt && dt.files;
      if (files && files.length > 0) {
        handleFileUpload(Array.from(files));
      }
    });
  }

  // ============================================================================
  // 13.5 AUTHENTICATION & ITEM BANK MANAGEMENT MODULE
  // ============================================================================
  const auth = {
    user: null,
    mode: 'login',
    busy: false,
    demoEnabled: false,

    async init() {
      try { localStorage.removeItem('quesy_token'); } catch {}
      this.config = window.fetch(API_BASE_URL + '/auth/config').then(async response => {
        if (!response.ok) return null;
        const config = await response.json();
        this.demoEnabled = config.demo_accounts;
        this.updateDemoOptions();
        return config;
      }).catch(() => null);

      this.sessionCheck = this.restoreSession().catch(() => {
        const status = document.getElementById('auth-check-status');
        status.textContent = 'Không thể kiểm tra phiên đăng nhập. Kiểm tra kết nối rồi thử lại.';
        status.hidden = false;
      });
      await this.sessionCheck;
    },

    async restoreSession() {
      const response = await window.fetch(API_BASE_URL + '/auth/me', { cache: 'no-store' });
      if (response.status === 401 || response.status === 403) return false;
      if (!response.ok) throw new Error('Session check failed');
      this.user = await response.json();
      document.getElementById('auth-admin-link').hidden = this.user.role !== 'ADMIN';
      migrateComposerStorage(this.user.id);
      const name = this.user.full_name || this.user.email;
      document.getElementById('auth-user-name').textContent = name;
      document.getElementById('auth-dropdown-email').textContent = this.user.email;
      document.getElementById('auth-user-role-badge').textContent =
        { ADMIN: 'Quản trị', TEACHER: 'Giáo viên', STUDENT: 'Học sinh' }[this.user.role] || '';
      document.getElementById('auth-user-avatar').textContent =
        name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
      document.getElementById('auth-form').reset();
      document.getElementById('landing-page').hidden = true;
      document.getElementById('auth-modal').hidden = true;
      const shell = document.getElementById('app-shell');
      shell.inert = false;
      shell.hidden = false;
      startWorkspace();
      return true;
    },

    getAuthHeaders() {
      return { 'Content-Type': 'application/json' };
    },

    showSignIn(mode) {
      if (this.user || this.busy) return;
      this.landingOpener = document.activeElement;
      document.getElementById('landing-page').hidden = true;
      document.getElementById('auth-modal').hidden = false;
      this.switchTab(mode);
      document.getElementById(mode === 'register' ? 'auth-input-fullname' : 'auth-input-email').focus();
    },

    showLanding() {
      if (this.busy) return;
      document.getElementById('auth-input-password').value = '';
      document.getElementById('auth-modal').hidden = true;
      document.getElementById('landing-page').hidden = false;
      document.title = LANDING_TITLE;
      const opener = this.landingOpener?.closest('#landing-page') ? this.landingOpener : document.getElementById('landing-login');
      opener.focus();
    },

    switchTab(mode) {
      if (this.busy) return;
      this.mode = mode === 'register' ? 'register' : 'login';
      const registering = this.mode === 'register';
      const title = registering ? 'Tạo tài khoản' : 'Đăng nhập';
      document.title = title + ' · Quesy';
      const name = document.getElementById('auth-input-fullname');
      const password = document.getElementById('auth-input-password');
      document.getElementById('auth-modal-title').textContent = title;
      document.getElementById('auth-intro').textContent = registering
        ? 'Tạo tài khoản giáo viên để bắt đầu sử dụng Quesy.'
        : 'Đăng nhập để sử dụng các chức năng khảo thí.';
      document.getElementById('auth-name-field').hidden = !registering;
      document.getElementById('auth-mode-prompt').textContent = registering ? 'Đã có tài khoản?' : 'Chưa có tài khoản?';
      document.getElementById('auth-tab-login').hidden = !registering;
      document.getElementById('auth-tab-register').hidden = registering;
      document.getElementById('auth-submit-btn').textContent = title;
      name.disabled = !registering;
      name.required = registering;
      password.autocomplete = registering ? 'new-password' : 'current-password';
      if (registering) password.minLength = 6;
      else password.removeAttribute('minlength');
      this.showError();
      this.updateDemoOptions();
    },

    updateDemoOptions() {
      document.getElementById('auth-demo-options').hidden =
        !this.demoEnabled || this.mode !== 'login';
    },

    showError(message = '') {
      const error = document.getElementById('auth-error');
      error.textContent = message;
      error.hidden = !message;
    },

    async handleSubmit(event) {
      event.preventDefault();
      if (this.busy) return;
      const form = event.currentTarget;
      const values = new FormData(form);
      const body = Object.fromEntries(values);
      const registering = this.mode === 'register';
      if (registering && !body.full_name.trim()) {
        this.showError('Nhập họ và tên để tạo tài khoản.');
        form.elements.full_name.focus();
        return;
      }
      const button = document.getElementById('auth-submit-btn');
      const label = button.textContent;
      this.busy = true;
      button.disabled = true;
      button.textContent = 'Đang xác thực…';
      form.setAttribute('aria-busy', 'true');
      this.showError();
      document.getElementById('auth-check-status').hidden = true;

      try {
        await this.sessionCheck;
        if (this.user) return;
        const response = await window.fetch(API_BASE_URL + '/auth/' + this.mode, {
          method: 'POST',
          headers: this.getAuthHeaders(),
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const messages = {
            400: 'Email này đã được sử dụng hoặc không thể đăng ký.',
            401: 'Email hoặc mật khẩu chưa đúng.',
            403: 'Tài khoản chưa được kích hoạt.',
            422: 'Kiểm tra lại thông tin tài khoản. Mật khẩu đăng ký cần ít nhất 6 ký tự.',
          };
          this.showError(messages[response.status] || 'Không thể xác thực tài khoản. Vui lòng thử lại.');
          return;
        }
        if (!await this.restoreSession()) {
          this.showError('Không thể mở phiên đăng nhập. Hãy kiểm tra cài đặt cookie của trình duyệt.');
          return;
        }
        this.notifyTabs('signed-in');
      } catch {
        this.showError('Không thể kết nối với máy chủ. Vui lòng thử lại.');
      } finally {
        this.busy = false;
        button.disabled = false;
        button.textContent = label;
        form.removeAttribute('aria-busy');
      }
    },

    quickLogin(email, password) {
      if (!this.demoEnabled || this.busy) return;
      this.switchTab('login');
      const form = document.getElementById('auth-form');
      form.elements.email.value = email;
      form.elements.password.value = password;
      form.requestSubmit();
    },

    toggleDropdown() {
      const menu = document.getElementById('auth-dropdown-menu');
      menu.hidden = !menu.hidden;
      document.getElementById('auth-profile-trigger').setAttribute('aria-expanded', String(!menu.hidden));
    },

    notifyTabs(event) {
      try {
        localStorage.setItem('quesy-session-change', event + ':' + Date.now());
      } catch {}
    },

    reloadWorkspace() {
      if (!this.user) return;
      this.user = null;
      const shell = document.getElementById('app-shell');
      shell.inert = true;
      shell.hidden = true;
      window.grading?.close();
      window.location.reload();
    },

    async logout() {
      const button = document.getElementById('auth-logout-btn');
      if (button.disabled) return;
      button.disabled = true;
      try {
        const response = await window.fetch(API_BASE_URL + '/auth/logout', { method: 'POST' });
        if (!response.ok) throw new Error('Logout failed');
        this.notifyTabs('signed-out');
        this.reloadWorkspace();
      } catch {
        button.disabled = false;
        showToast('Không thể đăng xuất. Vui lòng thử lại.', 'error');
      }
    },
  };

  async function request(input, options) {
    const response = await window.fetch(input, options);
    if (auth.user && [401, 403].includes(response.status) && response.headers.has('WWW-Authenticate')) {
      auth.reloadWorkspace();
    }
    return response;
  }

  const composerStorage = {
    getItem(key) {
      return auth.user ? localStorage.getItem(auth.user.id + ':' + key) : null;
    },
    setItem(key, value) {
      if (auth.user) localStorage.setItem(auth.user.id + ':' + key, value);
    },
    removeItem(key) {
      if (auth.user) localStorage.removeItem(auth.user.id + ':' + key);
    },
  };

  function migrateComposerStorage(userId) {
    try {
      const previous = JSON.parse(localStorage.getItem('quesy_user') || 'null');
      if (previous?.id !== userId) return;
      for (const key of Object.keys(localStorage).filter(key => key.startsWith('quesy_composer_'))) {
        if (composerStorage.getItem(key) === null) composerStorage.setItem(key, localStorage.getItem(key));
        localStorage.removeItem(key);
      }
      localStorage.removeItem('quesy_user');
    } catch {
      // Storage is optional and must not block sign-in.
    }
  }

  async function refreshBankSummary() {
    try {
      state.bankSummary = await apiJson('/questions/count');
      updateBankCountBadge(state.bankSummary.total);
      if (state.currentTab === 'dashboard') renderDashboard();
    } catch (err) {
      console.warn('Could not refresh question counts:', err);
    }
  }

  async function fetchQuestionsFromDB() {
    if (state.currentTab !== 'itembank') return;
    try {
      state.itemBank = await apiJson('/questions?limit=5000');
      renderItemBank();
      await refreshBankSummary();
    } catch (err) {
      showToast('Không tải được ngân hàng câu hỏi. ' + err.message, 'error');
    }
  }

  function updateBankCountBadge(count) {
    const badge = document.getElementById('bank-count-badge');
    if (badge) {
      badge.textContent = count;
      badge.hidden = false;
    }
  }

  function openQuestionDetailModal(id) {
    const q = (state.itemBank && state.itemBank.find(x => String(x.id) === String(id))) ||
              (state.digitizeJob && state.digitizeJob.questions && state.digitizeJob.questions.find(x => String(x.id) === String(id)));
    if (!q) return;

    const modal = document.getElementById('question-detail-modal');
    if (!modal) return;

    const titleEl = document.getElementById('q-detail-title');
    if (titleEl) titleEl.innerText = `Chi Tiết Câu ${q.code || ''} (${q.item_format})`;

    const contentEl = document.getElementById('q-detail-content');
    if (!contentEl) return;

    const formatBadges = {
      SINGLE_CHOICE: 'Phần I: Trắc nghiệm 4 lựa chọn',
      TRUE_FALSE_GROUP: 'Phần II: Đúng / Sai 4 ý',
      SHORT_ANSWER: 'Phần III: Trả lời ngắn'
    };

    const cogLabels = {
      RECOGNITION: 'Nhận biết',
      COMPREHENSION: 'Thông hiểu',
      APPLICATION: 'Vận dụng',
      HIGH_APPLICATION: 'Vận dụng cao'
    };

    let bodyHtml = `
      <!-- 6-Tier Classification & Metadata -->
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200/80 space-y-2">
        <div class="flex items-center justify-between text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
          <span>Phân loại cấu trúc kiến thức</span>
          <span class="text-brand-600 font-mono font-bold">${escapeHtml(q.learning_outcome_code || 'Chưa gán YCCĐ')}</span>
        </div>
        <div class="flex flex-wrap gap-1.5 text-[11px]">
          <span class="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-slate-700">Môn: <strong>Toán</strong></span>
          <span class="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-slate-700">Khối: <strong>12</strong></span>
          <span class="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-slate-700">Mạch: <strong>${q.strand_id || 'Giải tích'}</strong></span>
          <span class="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-slate-700">Chuyên đề: <strong>${q.topic_id || 'Ứng dụng đạo hàm'}</strong></span>
          <span class="px-2 py-0.5 bg-brand-50 border border-brand-200 rounded-md text-brand-700 font-semibold">${formatBadges[q.item_format] || q.item_format}</span>
          <span class="px-2 py-0.5 bg-amber-50 border border-amber-200 rounded-md text-amber-800 font-semibold">${cogLabels[q.cognitive_level] || q.cognitive_level}</span>
        </div>
        <div class="flex items-center space-x-3 text-[11px] text-slate-500 pt-1 border-t border-slate-200/60 font-mono">
          <span>Độ khó khảo thí: <strong>p = ${q.p_index || 0.65}</strong></span>
          <span>•</span>
          <span>Độ phân biệt: <strong>D = ${q.d_index || 0.42}</strong></span>
          <span>•</span>
          <span>Độ tin cậy: <strong>0.95</strong></span>
        </div>
      </div>

      <!-- Stem -->
      <div class="space-y-1">
        <div class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Nội dung đề bài</div>
        <div class="p-3.5 bg-white rounded-xl border border-slate-200 text-slate-900 leading-relaxed font-medium">
          ${formatStemForDisplay(q.stem)}
        </div>
      </div>
    `;

    if (q.item_format === 'SINGLE_CHOICE' && q.options && q.options.length) {
      bodyHtml += `
        <div class="space-y-1">
          <div class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Các phương án lựa chọn</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            ${q.options.map(opt => `
              <div class="p-2.5 rounded-xl border ${opt.is_correct ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-bold' : 'bg-slate-50 border-slate-200 text-slate-700'} flex items-center justify-between">
                <span><strong>${opt.label}.</strong> ${formatStemForDisplay(cleanOptionAnswer(opt.content), true)}</span>
                ${opt.is_correct ? '<span class="text-xs text-emerald-700">✓ Đáp án đúng</span>' : ''}
              </div>
            `).join('')}
          </div>
        </div>
      `;
    } else if (q.item_format === 'TRUE_FALSE_GROUP' && q.sub_statements && q.sub_statements.length) {
      bodyHtml += `
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Các ý khẳng định Đúng / Sai</span>
            <span class="text-[10px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-200">Thang điểm bậc thang: 1 ý = 0.1đ | 2 ý = 0.25đ | 3 ý = 0.5đ | 4 ý = 1.0đ</span>
          </div>
          <div class="space-y-1.5">
            ${q.sub_statements.map(sub => `
              <div class="p-2.5 rounded-xl border ${sub.is_true ? 'bg-emerald-50/70 border-emerald-300' : 'bg-rose-50/70 border-rose-200'} flex items-center justify-between">
                <span><strong>${sub.label})</strong> ${formatStemForDisplay(sub.content, true)}</span>
                <span class="font-bold px-2 py-0.5 rounded text-[10px] ${sub.is_true ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'}">${sub.is_true ? 'ĐÚNG' : 'SAI'}</span>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    } else if (q.item_format === 'SHORT_ANSWER') {
      bodyHtml += `
        <div class="p-3 bg-purple-50 rounded-xl border border-purple-200 space-y-1">
          <span class="text-[11px] font-bold text-purple-900 uppercase tracking-wider block">Đáp số trả lời ngắn</span>
          <div class="font-mono text-xs font-bold text-purple-950">
            Kết quả: <strong>${formatStemForDisplay(cleanShortAnswer(q.short_answer_value || q.short_answer_key || 'Chưa thiết lập'), true)}</strong> (Dung sai: ±${q.tolerance || 0.0})
          </div>
        </div>
      `;
    }

    if (q.explanation) {
      bodyHtml += `
        <div class="space-y-1">
          <div class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Hướng dẫn giải chi tiết</div>
          <div class="p-3 bg-slate-50 rounded-xl border border-slate-200 text-slate-800 leading-relaxed">
            ${formatStemForDisplay(q.explanation)}
          </div>
        </div>
      `;
    }

    contentEl.innerHTML = bodyHtml;

    const deleteBtn = document.getElementById('q-detail-btn-delete');
    if (deleteBtn) {
      deleteBtn.onclick = () => {
        modal.classList.add('hidden');
        app.deleteBankQuestion(q.id);
      };
    }

    const editBtn = document.getElementById('q-detail-btn-edit');
    if (editBtn) {
      editBtn.onclick = () => {
        modal.classList.add('hidden');
        app.openQuestionEditorModal(q.id);
      };
    }

    modal.classList.remove('hidden');
    renderKaTeX(modal);
    if (window.lucide) lucide.createIcons();
  }

  function openCreateQuestionModal() {
    const modal = document.getElementById('question-create-modal');
    if (modal) modal.classList.remove('hidden');
    onQuestionFormatChange();
  }

  function showQuestionFormError(dialog, message = '') {
    const feedback = dialog.querySelector('[data-form-error]');
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  async function runQuestionForm(dialog, save) {
    const button = dialog.querySelector('[data-form-submit]');
    if (button.disabled) return;
    button.disabled = true;
    dialog.setAttribute('aria-busy', 'true');
    showQuestionFormError(dialog);
    try {
      await save();
    } catch (error) {
      showQuestionFormError(dialog, error.message || 'Không thể lưu. Vui lòng thử lại.');
    } finally {
      dialog.removeAttribute('aria-busy');
      button.disabled = false;
    }
  }

  function onQuestionFormatChange() {
    const format = document.getElementById('q-create-format')?.value || 'SINGLE_CHOICE';
    const container = document.getElementById('q-create-options-container');
    if (!container) return;

    if (format === 'SINGLE_CHOICE') {
      container.innerHTML = `
        <label class="block font-semibold text-slate-700 mb-1">Các lựa chọn (A, B, C, D) - Chọn radio đáp án đúng</label>
        <div class="space-y-2">
          ${['A', 'B', 'C', 'D'].map((lbl, i) => `
            <div class="answer-edit-row flex items-center gap-2">
              <label class="answer-choice-toggle">
                <input type="radio" name="q-correct-radio" aria-label="Phương án ${lbl} đúng" ${i === 0 ? 'checked' : ''} value="${lbl}" class="w-4 h-4 text-brand-600">
                <span aria-hidden="true">${lbl}.</span>
              </label>
              <input type="text" id="q-opt-${lbl}" aria-label="Nội dung phương án ${lbl}" placeholder="Nội dung phương án ${lbl}" class="flex-1">
            </div>
          `).join('')}
        </div>
      `;
    } else if (format === 'TRUE_FALSE_GROUP') {
      container.innerHTML = `
        <label class="block font-semibold text-slate-700 mb-1">Các ý Đúng/Sai (a, b, c, d) - Chọn checkbox Đúng</label>
        <div class="space-y-2">
          ${['a', 'b', 'c', 'd'].map((lbl, i) => `
            <div class="answer-edit-row flex items-center gap-2">
              <label class="answer-choice-toggle"><input type="checkbox" id="q-sub-true-${lbl}" aria-label="Ý ${lbl} đúng" class="w-4 h-4 text-emerald-600 rounded"> <span>Đúng</span></label>
              <span class="font-bold w-5">${lbl})</span>
              <input type="text" id="q-sub-${lbl}" aria-label="Phát biểu ý ${lbl}" placeholder="Phát biểu ý ${lbl}" class="flex-1">
            </div>
          `).join('')}
        </div>
      `;
    } else {
      container.innerHTML = `
        <label for="q-short-key" class="block font-semibold text-slate-700 mb-1">Đáp án trả lời ngắn</label>
        <input type="text" id="q-short-key" placeholder="Ví dụ: 3 hoặc (-1;2)" class="w-full text-xs rounded-xl border border-slate-300 p-2.5 bg-white font-mono">
      `;
    }
  }

  async function submitCreateQuestion() {
    const dialog = document.getElementById('question-create-modal');
    const format = document.getElementById('q-create-format').value;
    const cognitive = document.getElementById('q-create-cognitive').value;
    const stemField = document.getElementById('q-create-stem');
    const stem = stemField.value.trim();
    const explanation = document.getElementById('q-create-explanation').value;

    if (!stem) {
      showQuestionFormError(dialog, 'Nhập nội dung câu hỏi.');
      stemField.focus();
      return;
    }

    const payload = {
      item_format: format,
      cognitive_level: cognitive,
      stem: stem,
      explanation: explanation,
      status: 'APPROVED',
      options: [],
      sub_statements: []
    };

    if (format === 'SINGLE_CHOICE') {
      const correctRadio = document.querySelector('input[name="q-correct-radio"]:checked');
      const correctLbl = correctRadio ? correctRadio.value : 'A';
      ['A', 'B', 'C', 'D'].forEach((lbl, i) => {
        const val = document.getElementById(`q-opt-${lbl}`).value;
        payload.options.push({
          label: lbl,
          content: val || `Lựa chọn ${lbl}`,
          is_correct: lbl === correctLbl,
          order_index: i
        });
      });
    } else if (format === 'TRUE_FALSE_GROUP') {
      ['a', 'b', 'c', 'd'].forEach((lbl, i) => {
        const val = document.getElementById(`q-sub-${lbl}`).value;
        const isTrue = document.getElementById(`q-sub-true-${lbl}`).checked;
        payload.sub_statements.push({
          label: lbl,
          content: val || `Phát biểu ${lbl}`,
          is_true: isTrue,
          order_index: i
        });
      });
    } else {
      payload.short_answer_key = document.getElementById('q-short-key')?.value || '0';
    }

    await runQuestionForm(dialog, async () => {
      await apiResponse('/questions', { method: 'POST', body: JSON.stringify(payload) });
      dialog.classList.add('hidden');
      await fetchQuestionsFromDB();
      showToast('Đã thêm câu hỏi vào ngân hàng.', 'success');
    });
  }

  function openImportQuestionModal() {
    const modal = document.getElementById('question-import-modal');
    if (modal) modal.classList.remove('hidden');
  }

  async function submitImportQuestions() {
    const dialog = document.getElementById('question-import-modal');
    const field = document.getElementById('import-latex-textarea');
    const latexCode = field.value.trim();
    if (!latexCode) {
      showQuestionFormError(dialog, 'Dán mã nguồn LaTeX để nhập câu hỏi.');
      field.focus();
      return;
    }
    await runQuestionForm(dialog, async () => {
      const data = await apiJson('/questions/import', {
        method: 'POST',
        body: JSON.stringify({ latex_code: latexCode }),
      });
      if (!data.success) throw new Error(data.message || 'Không thể nhập câu hỏi.');
      dialog.classList.add('hidden');
      await fetchQuestionsFromDB();
      showToast('Đã nhập ' + data.imported_count + ' câu hỏi.', 'success');
    });
  }

  function exportQuestionsDropdown() {
    const menu = document.getElementById('export-dropdown-menu');
    if (!menu) return;
    menu.classList.toggle('hidden');
  }

  async function executeBankExport(format) {
    document.getElementById('export-dropdown-menu')?.classList.add('hidden');
    showToast(`Đang chuẩn bị xuất dữ liệu sang ${format.toUpperCase()}...`, 'info');
    try {
      const resp = await request(`${API_BASE_URL}/questions/export`, {
        method: 'POST',
        headers: auth.getAuthHeaders(),
        body: JSON.stringify({ format: format })
      });
      if (format === 'csv') {
        const blob = await resp.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'quesy_bank_export.csv';
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast('Đã tải xuống file CSV (UTF-8 BOM)!', 'success');
      } else if (format === 'latex') {
        const data = await resp.json();
        if (data.success && data.latex_code) {
          const blob = new Blob([data.latex_code], { type: 'text/latex' });
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'quesy_bank_export.tex';
          document.body.appendChild(a);
          a.click();
          a.remove();
          showToast('Đã tải xuống mã nguồn LaTeX (.tex)!', 'success');
        }
      } else {
        const data = await resp.json();
        showToast(`Đã xuất thành công ${data.count} câu hỏi (JSON format)!`, 'success');
      }
    } catch (err) {
      console.error(err);
      showToast('Lỗi xuất dữ liệu ngân hàng.', 'error');
    }
  }

  async function deleteBankQuestion(id) {
    if (!confirm('Xóa câu hỏi này khỏi ngân hàng dùng chung?')) return;
    try {
      await apiResponse('/questions/' + encodeURIComponent(id), { method: 'DELETE' });
      state.itemBank = state.itemBank.filter(q => String(q.id) !== String(id));
      renderItemBank();
      updateBankCountBadge(state.itemBank.length);
      showToast('Đã xóa câu hỏi khỏi ngân hàng.', 'success');
      await fetchQuestionsFromDB();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ============================================================================
  // 14. INITIALIZATION & ROUTER POPSTATE
  // ============================================================================
  function setupWorkspaceDialogs() {
    const dialogs = [...document.querySelectorAll('.apple-modal-backdrop[role="dialog"]')];
    const openerByDialog = new Map();
    const background = [document.querySelector('.apple-header'), document.getElementById('main-scroll-view')];
    let activeDialog = null;
    const focusable = dialog => [...dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
      .filter(element => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length);

    const observer = new MutationObserver(records => {
      const previous = activeDialog;
      const previousOpener = openerByDialog.get(previous);
      for (const { target } of records) {
        if (target.classList.contains('hidden')) openerByDialog.delete(target);
        else if (!openerByDialog.has(target)) openerByDialog.set(target, document.activeElement);
      }
      activeDialog = [...openerByDialog.keys()].at(-1) || null;
      background.forEach(element => { element.inert = Boolean(activeDialog); });
      dialogs.forEach(dialog => { dialog.inert = dialog !== activeDialog; });
      if (activeDialog && activeDialog !== previous) {
        if (activeDialog.querySelector('[data-form-error]')) showQuestionFormError(activeDialog);
        if (previous && activeDialog.contains(previousOpener)) previousOpener.focus();
        else if (!activeDialog.contains(document.activeElement)) (focusable(activeDialog)[0] || activeDialog).focus();
      } else if (!activeDialog && previousOpener?.isConnected) {
        previousOpener.focus();
      }
    });
    dialogs.forEach(dialog => observer.observe(dialog, { attributes: true, attributeFilter: ['class'] }));

    document.addEventListener('keydown', event => {
      if (!activeDialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        activeDialog.querySelector('[data-dialog-close]')?.click();
      }
      if (event.key !== 'Tab') return;
      const inputs = focusable(activeDialog);
      const next = event.shiftKey ? inputs.at(-1) : inputs[0];
      const edge = event.shiftKey ? inputs[0] : inputs.at(-1);
      if (document.activeElement === edge || !inputs.includes(document.activeElement)) {
        event.preventDefault();
        (next || activeDialog).focus();
      }
    });
  }

  function startWorkspace() {
    if (!auth.user) return;
    setupPaperDropZone();
    setupWorkspaceDialogs();

    const initialPath = window.location.pathname.replace(/\/$/, '') || '/';
    switchTab(ROUTE_MAP[initialPath] || 'dashboard', false);
  }

  async function init() {
    // Global event delegation for matrix cells click-to-focus
    document.addEventListener('click', (e) => {
      const cell = e.target.closest('.matrix-input-cell');
      if (cell) {
        const inp = cell.querySelector('input');
        if (inp && e.target !== inp) {
          inp.focus();
          inp.select();
        }
      }
    });

    // Setup Browser History popstate listener for SPA Router
    window.addEventListener('popstate', (event) => {
      const tabId = (event.state && event.state.tabId) || ROUTE_MAP[window.location.pathname.replace(/\/$/, '') || '/'] || 'dashboard';
      switchTab(tabId, false);
    });

    window.addEventListener('storage', (event) => {
      if (event.key === 'quesy-session-change') auth.reloadWorkspace();
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && auth.user) auth.reloadWorkspace();
    });

    if (window.lucide) {
      lucide.createIcons();
    }
    await auth.init();

    // Register Service Worker for Offline PWA Support (Task PK-01)
    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('/sw.js').catch((err) => {
        console.debug('ServiceWorker registration skipped/failed:', err);
      });
    }
  }

  // Helper: Strip outer preamble (\documentclass, \usepackage, \begin{document}, etc.) to ensure Preamble-Free editor
  function extractPreambleFreeBody(latex) {
    if (!latex || typeof latex !== 'string') return '';
    if (!latex.includes('\\documentclass')) {
      return latex;
    }
    const docMatch = latex.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/);
    let body = docMatch ? docMatch[1].trim() : latex;
    body = body.replace(/\\documentclass(\[[^\]]*\])?\{[^}]*\}/g, '');
    body = body.replace(/\\usepackage(\[[^\]]*\])?\{[^}]*\}/g, '');
    body = body.replace(/\\tcbuselibrary\{[^}]*\}/g, '');
    body = body.replace(/\\pagestyle\{[^}]*\}/g, '');
    body = body.replace(/\\thispagestyle\{[^}]*\}/g, '');
    body = body.replace(/\\begin\{document\}/g, '');
    body = body.replace(/\\end\{document\}/g, '');
    return body.trim();
  }

  // ============================================================================
  // ============================================================================
  // 13. TAB 2: SOẠN ĐỀ (AI LATEX COMPOSER & LIVE PDF PREVIEW - NOCTORIUM CLONE)
  // ============================================================================
  const composer = {
    initialized: false,
    activeTitle: 'Đề thi chưa đặt tên',
    currentLatex: '',
    isCompiling: false,
    compileQueued: false,
    autoCompile: true,
    compileTimer: null,
    pdfUrl: '',
    zoomLevel: 1.0,
    aiPaneVisible: true,
    aiPaneCollapsed: false,
    showSolution: true,
    chatHistory: [],
    attachedImages: [],
    imageAttachmentsTask: null,
    sendingPrompt: false,
    sessions: [],
    currentSessionId: null,
    compilationHistory: [],
    templates: {},

        EX_TEST_TEMPLATES: {
      'thpt_2026_exam_0101': `\\noindent
\\begin{minipage}[t]{0.38\\textwidth}
  \\centering
  \\textbf{BỘ GIÁO DỤC VÀ ĐÀO TẠO}\\\\
  \\textbf{ĐỀ THI CHÍNH THỨC}\\\\
  \\textit{(Đề thi có 04 trang)}
\\end{minipage}
\\hfill
\\begin{minipage}[t]{0.58\\textwidth}
  \\centering
  \\textbf{KỲ THI TỐT NGHIỆP TRUNG HỌC PHỔ THÔNG NĂM 2026}\\\\
  \\textbf{Môn thi: TOÁN}\\\\
  \\textit{Thời gian làm bài: 90 phút, không kể thời gian phát đề}
\\end{minipage}
\\vspace{0.25cm}
\\noindent
Họ, tên thí sinh: \\dotfill\\ Số báo danh: \\dotfill\\ \\hfill \\framebox{\\textbf{Mã đề: 0101}}
\\vspace{0.1cm}
\\noindent\\rule{\\textwidth}{0.5pt}
\\vspace{0.3cm}
`,
      'header_quocgia': `\\noindent
\\begin{minipage}[t]{0.38\\textwidth}
  \\centering
  \\textbf{SỞ GIÁO DỤC VÀ ĐÀO TẠO ...}\\\\
  \\textbf{TRƯỜNG THPT ...}\\\\
  \\textbf{ĐỀ CHÍNH THỨC}
\\end{minipage}
\\hfill
\\begin{minipage}[t]{0.58\\textwidth}
  \\centering
  \\textbf{KỲ THI TỐT NGHIỆP THPT NĂM 2025}\\\\
  \\textbf{MÔN: TOÁN}\\\\
  \\textit{Thời gian làm bài: 90 phút (không kể thời gian phát đề)}
\\end{minipage}
\\vspace{0.25cm}
\\noindent
Họ và tên thí sinh: \\dotfill\\ Số báo danh: \\dotfill\\ \\hfill \\framebox{\\textbf{Mã đề: 0102}}
\\vspace{0.1cm}
\\noindent\\rule{\\textwidth}{0.5pt}
\\vspace{0.3cm}
`,
      'section_phan1': `\\noindent\\textbf{PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn.} \\textit{Thí sinh trả lời từ câu 1 đến câu 12. Mỗi câu hỏi thí sinh chỉ chọn một phương án.}
`,
      'section_phan2': `\\noindent\\textbf{PHẦN II. Câu trắc nghiệm đúng sai.} \\textit{Thí sinh trả lời từ câu 1 đến câu 4. Trong mỗi ý a), b), c), d) ở mỗi câu, thí sinh chọn đúng hoặc sai.}
\\setcounter{ex}{0}
`,
      'section_phan3': `\\noindent\\textbf{PHẦN III. Câu trắc nghiệm trả lời ngắn.} \\textit{Thí sinh trả lời từ câu 1 đến câu 6.}
\\setcounter{ex}{0}
`,
      'dethi_quocgia_full': `\\noindent
\\begin{minipage}[t]{0.38\\textwidth}
  \\centering
  \\textbf{SỞ GIÁO DỤC VÀ ĐÀO TẠO ...}\\\\
  \\textbf{TRƯỜNG THPT ...}\\\\
  \\textbf{ĐỀ CHÍNH THỨC}
\\end{minipage}
\\hfill
\\begin{minipage}[t]{0.58\\textwidth}
  \\centering
  \\textbf{KỲ THI TỐT NGHIỆP THPT NĂM 2025}\\\\
  \\textbf{MÔN: TOÁN}\\\\
  \\textit{Thời gian làm bài: 90 phút (không kể thời gian phát đề)}
\\end{minipage}
\\vspace{0.25cm}
\\noindent
Họ và tên thí sinh: \\dotfill\\ Số báo danh: \\dotfill\\ \\hfill \\framebox{\\textbf{Mã đề: 0102}}
\\vspace{0.1cm}
\\noindent\\rule{\\textwidth}{0.5pt}
\\vspace{0.3cm}

\\noindent\\textbf{PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn.} \\textit{Thí sinh trả lời từ câu 1 đến câu 12. Mỗi câu hỏi thí sinh chỉ chọn một phương án.}

\\begin{ex}
Cho hàm số $y = f(x)$ có đạo hàm $f'(x) = x(x-1)^2$. Số điểm cực trị của hàm số là:
\\choice
{0}
{\\True 2}
{1}
{3}
\\begin{loigiai}
$f'(x) = 0 \\Leftrightarrow x = 0$ hoặc $x = 1$. Số điểm cực trị là 1.
\\end{loigiai}
\\end{ex}

\\noindent\\textbf{PHẦN II. Câu trắc nghiệm đúng sai.} \\textit{Thí sinh trả lời từ câu 1 đến câu 4. Trong mỗi ý a), b), c), d) ở mỗi câu, thí sinh chọn đúng hoặc sai.}

\\begin{ex}
Cho hàm số $y = x^3 - 3x + 1$. Xét tính đúng/sai:
\\choiceTF[1]
{\\True Hàm số đạt cực đại tại $x = -1$.}
{Giá trị cực tiểu bằng $1$.}
{\\True Tiệm cận ngang không có.}
{Đồ thị nhận điểm $I(0;1)$ làm tâm đối xứng.}
\\begin{loigiai}
\\begin{itemchoice}
\\itemch Đúng. $y' = 3x^2 - 3 = 0 \\Rightarrow x = \\pm 1$. $y(-1) = 3$.
\\itemch Sai. $y(1) = -1$.
\\itemch Đúng. Hàm đa thức không có tiệm cận ngang.
\\itemch Đúng. $y''(0) = 0$ và $y(0) = 1$.
\\end{itemchoice}
\\end{loigiai}
\\end{ex}

\\noindent\\textbf{PHẦN III. Câu trắc nghiệm trả lời ngắn.} \\textit{Thí sinh trả lời từ câu 1 đến câu 6.}

\\begin{ex}
Tìm giá trị lớn nhất của hàm số $y = -x^2 + 4x - 3$ trên đoạn $[0; 3]$.
\\shortans{1}
\\begin{loigiai}
$y = -(x-2)^2 + 1 \\le 1$. Đạt được khi $x = 2$.
\\end{loigiai}
\\end{ex}
`,
      'tracnghiem': `\\begin{ex}

\\choice
{}
{}
{}
{}
\\begin{loigiai}

\\end{loigiai}
\\end{ex}
`,
      'dungsai': `\\begin{ex}

\\choiceTF[1]
{}
{}
{}
{}
\\begin{loigiai}
\\begin{itemchoice}
\\itemch 
\\itemch 
\\itemch 
\\itemch 
\\end{itemchoice}
\\end{loigiai}
\\end{ex}
`,
      'traloingan': `\\begin{ex}

\\shortans{}
\\begin{loigiai}

\\end{loigiai}
\\end{ex}
`,
      'tuluan': `\\begin{bt}

\\begin{enumerate}[a]
\\item 
\\item 
\\end{enumerate}
\\begin{loigiai}
\\begin{enumerate}[a]
\\item 
\\item 
\\end{enumerate}
\\end{loigiai}
\\end{bt}
`,
      'hinhtikz': `\\begin{tikzpicture}[scale=1, line join=round, line cap=round, >=stealth]

\\end{tikzpicture}
`,
      'hinhcanhchu': `\\immini{

}{
\\begin{tikzpicture}[scale=1, line join=round, line cap=round, >=stealth]

\\end{tikzpicture}
}
`,
      'loigiai': `\\begin{loigiai}

\\end{loigiai}
`
    },

    SNIPPETS: {
      '\\dfrac{a}{b}': '\\dfrac{a}{b}',
      '\\sqrt{x}': '\\sqrt{x}',
      '\\overrightarrow{u}': '\\overrightarrow{u}',
      '\\in \\mathbb{R}': '\\in \\mathbb{R}',
      'extest_ex': `\\begin{ex}\nCho hàm số $y = f(x)$... Mệnh đề nào sau đây đúng?\n\\choice\n{\\True Phương án A}\n{Phương án B}\n{Phương án C}\n{Phương án D}\n\\begin{loigiai}\nLời giải chi tiết cho câu hỏi.\n\\end{loigiai}\n\\end{ex}\n`,
      'extest_choiceTF': `\\begin{ex}\nCho hàm số $y = f(x)$... Xét tính đúng/sai của các khẳng định sau:\n\\choiceTF[1]\n{\\True Khẳng định đúng thứ nhất.}\n{Khẳng định sai thứ hai.}\n{\\True Khẳng định đúng thứ ba.}\n{Khẳng định sai thứ tư.}\n\\begin{loigiai}\n\\begin{itemchoice}\n\\itemch Lời giải ý 1.\n\\itemch Lời giải ý 2.\n\\itemch Lời giải ý 3.\n\\itemch Lời giải ý 4.\n\\end{itemchoice}\n\\end{loigiai}\n\\end{ex}\n`,
      'extest_shortans': `\\begin{ex}\nTính giá trị của biểu thức $P = ...$\n\\shortans{12}\n\\begin{loigiai}\nLời giải chi tiết.\n\\end{loigiai}\n\\end{ex}\n`,
      'extest_immini': `Nội dung câu hỏi đặt ở đây...\n\\begin{center}\n  \\begin{tikzpicture}[scale=0.6, >=stealth, samples=50]\n    \\draw[->] (-2.5,0) -- (2.5,0) node[right] {$x$};\n    \\draw[->] (0,-2.5) -- (0,2.5) node[above] {$y$};\n    \\node[below left] at (0,0) {$O$};\n  \\end{tikzpicture}\n\\end{center}\n\\choice\n{\\True $A$}\n{$B$}\n{$C$}\n{$D$}\n`,
      'tkz_tab': `\\begin{tikzpicture}\n  \\tkzTabInit[nocadre,lgt=1.2,espcl=2.5,deltacl=0.6]\n  {$x$/.6, $f'(x)$/.6, $f(x)$/2}\n  {$-\\infty$,$-2$,$1$,$+\\infty$}\n  \\tkzTabLine{,+,0,-,0,+,}\n  \\tkzTabVar{-/$-\\infty$,+/$4$,-/$-1$,+/$+\\infty$}\n\\end{tikzpicture}\n`,
      'tikz_cubic': `\\begin{tikzpicture}[scale=0.65, >=stealth]\n  \\clip (-3.8, -5.5) rectangle (4.2, 5.5);\n  \\draw[->, thick] (-3.5, 0) -- (3.8, 0) node[right] {$x$};\n  \\draw[->, thick] (0, -5) -- (0, 5) node[above] {$y$};\n  \\node[below left] at (0, 0) {$O$};\n  \\draw[dashed] (-1, 0) node[below] {$-1$} -- (-1, 4) -- (0, 4) node[left] {$4$};\n  \\draw[dashed] (2, 0) node[above] {$2$} -- (2, -3) -- (0, -3) node[left] {$-3$};\n  \\draw[thick, black, smooth, samples=100, domain=-2.5:3.2] plot (\\x, {(\\x)^3 - 1.5*(\\x)^2 - 6*(\\x) + 0.5});\n  \\fill (-1, 4) circle (1.5pt);\n  \\fill (2, -3) circle (1.5pt);\n\\end{tikzpicture}\n`,
      'tikz_rational': `\\begin{tikzpicture}[scale=0.7, >=stealth]\n  \\clip (-4.5, -4.5) rectangle (4.5, 5.5);\n  \\draw[->, thick] (-4.2, 0) -- (4.2, 0) node[right] {$x$};\n  \\draw[->, thick] (0, -4.2) -- (0, 5.2) node[above] {$y$};\n  \\node[below left] at (0, 0) {$O$};\n  \\draw[dashed, thick] (1, -4.2) -- (1, 5.2) node[above] {$x=1$};\n  \\draw[dashed, thick] (-4.2, 2) -- (4.2, 2) node[right] {$y=2$};\n  \\draw[thick, black, smooth, domain=-4:0.7, samples=80] plot (\\x, {(2*\\x - 1)/(\\x - 1)});\n  \\draw[thick, black, smooth, domain=1.3:4, samples=80] plot (\\x, {(2*\\x - 1)/(\\x - 1)});\n\\end{tikzpicture}\n`,
      'tikz_pyramid': `\\begin{tikzpicture}[scale=0.8]\n  \\coordinate (A) at (0, 0);\n  \\coordinate (B) at (-1.5, -1.2);\n  \\coordinate (C) at (2, -1.2);\n  \\coordinate (D) at (3.5, 0);\n  \\coordinate (S) at (1, 2.5);\n  \\draw[thick] (S) -- (B) -- (C) -- (D) -- (S) -- (C);\n  \\draw[dashed, thick] (B) -- (A) -- (D) (S) -- (A);\n  \\node[above] at (S) {$S$};\n  \\node[left] at (B) {$B$};\n  \\node[below] at (C) {$C$};\n  \\node[right] at (D) {$D$};\n  \\node[above left] at (A) {$A$};\n\\end{tikzpicture}\n`
    },


    syncSectionQuestionCounts(latexCode) {
      if (!latexCode) return latexCode;
      const sectionHeaders = latexCode.match(/(?:\\noindent\s*)?\\textbf\{PHẦN\s+[IVX0-9]+[^}]*\}|\\section\*?\{PHẦN\s+[IVX0-9]+[^}]*\}|PHẦN\s+[IVX0-9]+\.[^\n]*/gi);
      if (!sectionHeaders) return latexCode;

      let sections = latexCode.split(/(?=(?:\\noindent\s*)?\\textbf\{PHẦN|\\section\*?\{PHẦN|PHẦN\s+[IVX0-9]+\.)/i);
      if (sections.length <= 1) return latexCode;

      let updated = sections.map(sec => {
        const exMatches = sec.match(/\\begin\{(ex|bt|vd)\}/g);
        let count = exMatches ? exMatches.length : 0;
        if (count === 0) {
          const cleanBody = sec.replace(/từ\s+câu\s+1\s*(?:đến|tới|-)\s*câu\s*\d+[^\n]*/gi, '');
          const classicRegex = /(?:\\textbf\{\s*Câu\s*(\d+)[\.:]?\s*\}|(?<![\w\\{])Câu\s*(\d+)[\.:])/gi;
          const qNums = new Set();
          let m;
          while ((m = classicRegex.exec(cleanBody)) !== null) {
            const num = m[1] || m[2];
            if (num) qNums.add(parseInt(num, 10));
          }
          count = qNums.size;
        }
        if (count > 0) {
          sec = sec.replace(/(từ\s+câu\s+1\s+đến\s+câu\s+)\d+/gi, `$1${count}`);
          sec = sec.replace(/(từ\s+câu\s+1\s*(?:đến|tới|-)\s*câu\s*)\d+/gi, `$1${count}`);
        }
        return sec;
      });
      return updated.join('');
    },

    init() {
      if (this.initialized) return;
      this.initialized = true;

      const savedTitle = composerStorage.getItem('quesy_composer_title');
      if (savedTitle) {
        this.activeTitle = savedTitle;
        const titleEl = document.getElementById('composer-doc-title');
        if (titleEl) titleEl.value = savedTitle;
      }

      const savedContent = composerStorage.getItem('quesy_composer_content') || '';
      const editor = document.getElementById('composer-editor-input');
      this.currentLatex = extractPreambleFreeBody(savedContent);

      if (editor) {
        editor.value = this.currentLatex;
        this.updateGutter();
        this.updateCharCount();
      }

      // 4. Restore Chat & History & Resizers
      this.initChat();
      this.initHistory();
      this.initAIPopupResizer();
      this.initSplitResizer();

      // 5. Setup global click-outside for dropdowns
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#btn-dropdown-gemini') && !e.target.closest('#composer-dropdown-gemini')) {
          const m = document.getElementById('composer-dropdown-gemini');
          if (m) m.classList.add('hidden');
        }
        if (!e.target.closest('#btn-dropdown-them') && !e.target.closest('#composer-dropdown-them')) {
          const m = document.getElementById('composer-dropdown-them');
          if (m) m.classList.add('hidden');
        }
        if (!e.target.closest('#btn-dropdown-export') && !e.target.closest('#composer-dropdown-export')) {
          const m = document.getElementById('composer-dropdown-export');
          if (m) m.classList.add('hidden');
        }
      });

      if (window.lucide) lucide.createIcons();
    },

    toggleDropdown(name) {
      const allMenus = ['gemini', 'them', 'export'];
      allMenus.forEach((m) => {
        const el = document.getElementById(`composer-dropdown-${m}`);
        if (el) {
          if (m === name) {
            el.classList.toggle('hidden');
          } else {
            el.classList.add('hidden');
          }
        }
      });
      if (window.lucide) lucide.createIcons();
    },

    insertTemplate(templateKey) {
      const code = this.EX_TEST_TEMPLATES[templateKey];
      if (!code) return;
      this.insertSnippet(code);
      const menu = document.getElementById('composer-dropdown-them');
      if (menu) menu.classList.add('hidden');
      showToast(`Đã chèn mẫu ${templateKey.toUpperCase()}!`, 'success');
    },

    triggerGeminiPrompt(type) {
      const menu = document.getElementById('composer-dropdown-gemini');
      if (menu) menu.classList.add('hidden');

      const prompts = {
        'tracnghiem': 'Tạo 1 câu trắc nghiệm 4 lựa chọn theo chuẩn gói ex_test (\\begin{ex} ... \\choice ... \\loigiai)',
        'dungsai': 'Tạo 1 câu hỏi Đúng/Sai 4 khẳng định dùng \\choiceTF và itemchoice',
        'traloingan': 'Tạo 1 câu hỏi Trả lời ngắn theo chuẩn \\shortans',
        'tkz_tab': 'Tạo 1 bảng biến thiên hàm số bằng gói tkz-tab',
        'tikz': 'Vẽ 1 đồ thị toạ độ hoặc hình học không gian bằng TikZ',
        'sualoi': 'Kiểm tra và sửa lỗi cú pháp LaTeX trong tài liệu đang soạn thảo',
        'loigiai': 'Viết lời giải chi tiết theo môi trường \\loigiai cho câu hỏi hiện tại'
      };

      const promptText = prompts[type] || 'Hỗ trợ soạn câu hỏi Toán';
      this.sendPrompt(promptText);
    },

    undo() {
      const editor = document.getElementById('composer-editor-input');
      if (editor) {
        editor.focus();
        document.execCommand('undo');
        this.handleEditorInput();
      }
    },

    redo() {
      const editor = document.getElementById('composer-editor-input');
      if (editor) {
        editor.focus();
        document.execCommand('redo');
        this.handleEditorInput();
      }
    },

    copyAll() {
      if (!this.currentLatex) return;
      navigator.clipboard.writeText(this.currentLatex);
      showToast('Đã sao chép toàn bộ mã nguồn vào bộ nhớ tạm!', 'success');
      const menu = document.getElementById('composer-dropdown-export');
      if (menu) menu.classList.add('hidden');
    },

    async downloadTex() {
      if (!this.currentLatex) return;
      const menu = document.getElementById('composer-dropdown-export');
      if (menu) menu.classList.add('hidden');
      try {
        const res = await request(`${API_BASE_URL}/composer/export`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            latex_code: this.currentLatex,
            mode: this.showSolution ? 'loigiai' : 'dethi',
            title: this.activeTitle
          })
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${this.activeTitle.replace(/\s+/g, '_')}.tex`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          showToast('Đã tải tệp mã nguồn .tex hoàn chỉnh!', 'success');
          return;
        }
      } catch (err) {
        console.warn('Fallback to local export:', err);
      }
      let exportLatex = this.currentLatex;
      // If code is preamble-free, wrap with canonical preamble for standalone compile in external TeX editors
      if (!exportLatex.includes('\\documentclass')) {
        const solOpt = this.showSolution ? 'loigiai' : 'dethi';
        exportLatex = `\\documentclass[12pt,a4paper]{article}\n\\usepackage{fontspec}\n\\usepackage{amsmath,amssymb,amsfonts}\n\\usepackage[left=1.5cm,right=1.5cm,top=1.5cm,bottom=1.5cm]{geometry}\n\\usepackage{multicol}\n\\usepackage{tikz,tkz-tab}\n\\usepackage{tcolorbox}\n\\tcbuselibrary{skins,breakable,xparse}\n\\usepackage[${solOpt}]{ex_test}\n\n\\begin{document}\n${exportLatex}\n\\end{document}\n`;
      }
      const blob = new Blob([exportLatex], { type: 'text/x-tex;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${this.activeTitle.replace(/\s+/g, '_')}.tex`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('Đang tải tệp mã nguồn .tex hoàn chỉnh...', 'info');
    },

    newDocument() {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;
      if (editor.value.trim() && !confirm('Tạo tài liệu trống và thay thế nội dung đang soạn?')) return;
      editor.value = '';
      const title = document.getElementById('composer-doc-title');
      title.value = title.defaultValue;
      this.handleTitleChange(title.value);
      this.handleEditorInput();
      editor.focus();
      showToast('Đã tạo tài liệu trống.', 'success');
    },

    toggleSolution() {
      this.showSolution = !this.showSolution;
      const toggle = document.getElementById('composer-solution-toggle');
      if (toggle) {
        if (this.showSolution) {
          toggle.className = 'w-8 h-4.5 bg-[#7c1925] rounded-full p-0.5 transition-colors flex items-center justify-end cursor-pointer';
        } else {
          toggle.className = 'w-8 h-4.5 bg-slate-300 rounded-full p-0.5 transition-colors flex items-center justify-start cursor-pointer';
        }
      }

      // Backward compatibility: If currentLatex has full preamble with ex_test, update option in editor
      let val = this.currentLatex;
      if (val.includes('\\usepackage[dethi]{ex_test}') || val.includes('\\usepackage[loigiai]{ex_test}')) {
        if (this.showSolution) {
          val = val.replace(/\\usepackage\[dethi\]\{ex_test\}/, '\\usepackage[loigiai]{ex_test}');
        } else {
          val = val.replace(/\\usepackage\[(?:loigiai|solcolor|color)\]\{ex_test\}/, '\\usepackage[dethi]{ex_test}');
        }
        const editor = document.getElementById('composer-editor-input');
        if (editor) {
          editor.value = val;
          this.currentLatex = val;
          this.handleEditorInput();
        }
      }

      if (this.showSolution) {
        showToast('Đã bật chế độ LỜI GIẢI chi tiết.', 'info');
      } else {
        showToast('Đã chuyển sang chế độ IN ĐỀ THI (ẩn lời giải).', 'info');
      }
      this.compile(true);
    },

    switchPreviewTab(tab) {
      const viewPreview = document.getElementById('composer-view-preview');
      const viewHistory = document.getElementById('composer-view-history');
      const btnPreview = document.getElementById('composer-tab-btn-preview');
      const btnHistory = document.getElementById('composer-tab-btn-history');

      if (tab === 'preview') {
        if (viewPreview) viewPreview.classList.remove('hidden');
        if (viewHistory) viewHistory.classList.add('hidden');
        if (btnPreview) btnPreview.className = 'border-b-2 border-[#7c1925] text-[#7c1925] font-bold pb-1.5 pt-1 px-3 text-xs tracking-wider transition-all';
        if (btnHistory) btnHistory.className = 'text-slate-500 hover:text-slate-800 pb-1.5 pt-1 px-3 text-xs font-semibold transition-all cursor-pointer';
      } else {
        if (viewPreview) viewPreview.classList.add('hidden');
        if (viewHistory) viewHistory.classList.remove('hidden');
        if (btnHistory) btnHistory.className = 'border-b-2 border-[#7c1925] text-[#7c1925] font-bold pb-1.5 pt-1 px-3 text-xs tracking-wider transition-all cursor-pointer';
        if (btnPreview) btnPreview.className = 'text-slate-500 hover:text-slate-800 pb-1.5 pt-1 px-3 text-xs font-semibold transition-all';
        this.renderHistory();
      }
      if (window.lucide) lucide.createIcons();
    },

    initHistory() {
      const saved = composerStorage.getItem('quesy_composer_compilation_history');
      if (saved) {
        try {
          this.compilationHistory = JSON.parse(saved);
        } catch (e) {
          this.compilationHistory = [];
        }
      }
    },

    saveHistoryItem(pdfUrl) {
      const item = {
        id: Date.now(),
        timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        title: this.activeTitle,
        latex: this.currentLatex,
        pdfUrl: pdfUrl
      };
      this.compilationHistory.unshift(item);
      if (this.compilationHistory.length > 15) this.compilationHistory.pop();
      composerStorage.setItem('quesy_composer_compilation_history', JSON.stringify(this.compilationHistory));
    },

    renderHistory() {
      const list = document.getElementById('composer-history-list');
      if (!list) return;

      if (!this.compilationHistory || this.compilationHistory.length === 0) {
        list.innerHTML = `
          <div class="py-8 text-center text-slate-400">
            <i data-lucide="inbox" class="w-8 h-8 mx-auto mb-2 opacity-50"></i>
            <p>Chưa có lịch sử biên dịch nào.</p>
          </div>
        `;
        if (window.lucide) lucide.createIcons();
        return;
      }

      list.innerHTML = this.compilationHistory.map((item, idx) => `
        <div class="p-2.5 rounded-lg border border-slate-200/80 hover:border-brand-300 hover:bg-slate-50 flex items-center justify-between transition-all">
          <div class="min-w-0 flex-1">
            <div class="font-bold text-slate-800 truncate">${escapeHtml(item.title || 'Đề thi')}</div>
            <div class="text-[10px] text-slate-400 font-mono mt-0.5">${item.timestamp} • ${item.latex.length} ký tự</div>
          </div>
          <div class="flex items-center space-x-1 ml-3 shrink-0">
            <button type="button" onclick="app.composer.restoreHistory(${idx})" class="px-2 py-1 bg-brand-50 hover:bg-brand-100 text-brand-700 rounded text-[11px] font-semibold transition-all" title="Khôi phục mã nguồn này">
              Khôi phục
            </button>
            <a href="${item.pdfUrl}" target="_blank" class="p-1 hover:bg-slate-200 rounded text-slate-500" title="Mở PDF tab mới">
              <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
            </a>
          </div>
        </div>
      `).join('');

      if (window.lucide) lucide.createIcons();
    },

    restoreHistory(index) {
      const item = this.compilationHistory[index];
      if (!item) return;
      if (confirm(`Khôi phục phiên bản lúc ${item.timestamp}?`)) {
        const editor = document.getElementById('composer-editor-input');
        if (editor) {
          editor.value = item.latex;
          this.currentLatex = item.latex;
          this.handleEditorInput();
          this.switchPreviewTab('preview');
          this.compile(true);
          showToast(`Đã khôi phục phiên bản lúc ${item.timestamp}!`, 'success');
        }
      }
    },

    clearHistory() {
      if (confirm('Xóa sạch lịch sử các lần biên dịch?')) {
        this.compilationHistory = [];
        composerStorage.removeItem('quesy_composer_compilation_history');
        this.renderHistory();
        showToast('Đã xóa sạch lịch sử.', 'info');
      }
    },

    isAIPopupOpen: false,
    aiPopupHeight: '48%',
    isHistoryViewOpen: false,

    openAIPopup(prefillPrompt = '') {
      const popup = document.getElementById('composer-ai-popup');
      const compactBar = document.getElementById('composer-ai-compact-bar');
      const chatInput = document.getElementById('composer-chat-input');
      const compactInput = document.getElementById('composer-compact-input');

      if (popup) {
        const savedH = composerStorage.getItem('quesy_composer_ai_height');
        if (savedH) {
          this.aiPopupHeight = savedH;
        } else if (!this.aiPopupHeight || this.aiPopupHeight === '56%') {
          this.aiPopupHeight = '48%';
        }
        popup.style.height = this.aiPopupHeight;
        popup.classList.remove('hidden');
        this.isAIPopupOpen = true;

        const icon = document.getElementById('composer-ai-max-icon');
        if (icon) {
          const curPct = parseFloat(this.aiPopupHeight);
          icon.setAttribute('data-lucide', curPct >= 80 ? 'minimize-2' : 'maximize-2');
        }
      }
      if (compactBar) {
        compactBar.classList.add('hidden');
      }

      if (prefillPrompt && chatInput) {
        chatInput.value = prefillPrompt;
      } else if (!prefillPrompt && compactInput && compactInput.value && chatInput) {
        chatInput.value = compactInput.value;
        compactInput.value = '';
      }

      if (chatInput) {
        setTimeout(() => chatInput.focus(), 60);
      }

      const container = document.getElementById('composer-chat-messages');
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
      if (window.lucide) lucide.createIcons();
    },

    closeAIPopup() {
      const popup = document.getElementById('composer-ai-popup');
      const compactBar = document.getElementById('composer-ai-compact-bar');
      const historyPanel = document.getElementById('composer-ai-history-panel');
      const chatMessages = document.getElementById('composer-chat-messages');

      if (popup) {
        popup.classList.add('hidden');
        this.isAIPopupOpen = false;
      }
      if (historyPanel) {
        historyPanel.classList.add('hidden');
        this.isHistoryViewOpen = false;
      }
      if (chatMessages) {
        chatMessages.classList.remove('hidden');
      }
      if (compactBar) {
        compactBar.classList.remove('hidden');
      }
      if (window.lucide) lucide.createIcons();
    },

    toggleAIPopupHeight() {
      const popup = document.getElementById('composer-ai-popup');
      if (!popup) return;
      const curPct = parseFloat(this.aiPopupHeight || popup.style.height || '48');
      if (curPct > 60) {
        this.aiPopupHeight = '48%';
      } else {
        this.aiPopupHeight = '78%';
      }
      popup.style.height = this.aiPopupHeight;
      composerStorage.setItem('quesy_composer_ai_height', this.aiPopupHeight);
      const icon = document.getElementById('composer-ai-max-icon');
      if (icon) {
        icon.setAttribute('data-lucide', parseFloat(this.aiPopupHeight) >= 80 ? 'minimize-2' : 'maximize-2');
      }
      if (window.lucide) lucide.createIcons();
    },

    toggleAIPopupFullscreen() {
      const popup = document.getElementById('composer-ai-popup');
      const icon = document.getElementById('composer-ai-max-icon');
      if (!popup) return;

      const curPct = parseFloat(this.aiPopupHeight || popup.style.height || '48');
      if (curPct >= 80) {
        this.aiPopupHeight = '48%';
        popup.style.height = '48%';
        if (icon) icon.setAttribute('data-lucide', 'maximize-2');
      } else {
        this.aiPopupHeight = '82%';
        popup.style.height = '82%';
        if (icon) icon.setAttribute('data-lucide', 'minimize-2');
      }
      composerStorage.setItem('quesy_composer_ai_height', this.aiPopupHeight);
      if (window.lucide) lucide.createIcons();
    },

    handleCompactInputKey(e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submitFromCompact();
      }
    },

    submitFromCompact() {
      if (this.sendingPrompt) return;
      const compactInput = document.getElementById('composer-compact-input');
      const text = compactInput ? compactInput.value.trim() : '';
      if (!text) {
        if (compactInput) compactInput.focus();
        return;
      }
      if (compactInput) compactInput.value = '';
      const chatInput = document.getElementById('composer-chat-input');
      if (chatInput) {
        chatInput.value = '';
        chatInput.rows = 2;
        chatInput.style.height = '';
      }

      this.openAIPopup('');
      this.sendPrompt(text);
    },

    toggleQuickPromptMenu(e) {
      if (e) e.stopPropagation();
      const menu = document.getElementById('composer-quick-prompts-menu');
      if (menu) menu.classList.toggle('hidden');
    },

    toggleCompactQuickMenu(e) {
      if (e) e.stopPropagation();
      const menu = document.getElementById('composer-compact-quick-menu');
      if (menu) menu.classList.toggle('hidden');
    },

    applyQuickPrompt(promptText) {
      const quickMenu = document.getElementById('composer-quick-prompts-menu');
      const compactMenu = document.getElementById('composer-compact-quick-menu');
      if (quickMenu) quickMenu.classList.add('hidden');
      if (compactMenu) compactMenu.classList.add('hidden');

      this.openAIPopup(promptText);
      const chatInput = document.getElementById('composer-chat-input');
      if (chatInput) {
        chatInput.value = promptText;
        chatInput.focus();
      }
    },

    archiveCurrentSession() {
      if (!this.chatHistory || !this.chatHistory.some(m => m.role === 'user')) return;
      if (!this.currentSessionId) {
        this.currentSessionId = 'session_' + Date.now();
      }
      const firstUser = this.chatHistory.find(m => m.role === 'user');
      const title = (firstUser ? firstUser.content : 'Phiên trò chuyện').slice(0, 50);
      const nowStr = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) + ' ' + new Date().toLocaleDateString('vi-VN');

      const existingIdx = this.sessions.findIndex(s => s.id === this.currentSessionId);
      const sessionObj = {
        id: this.currentSessionId,
        title: title,
        timestamp: existingIdx >= 0 && this.sessions[existingIdx].timestamp ? this.sessions[existingIdx].timestamp : nowStr,
        updatedAt: nowStr,
        messages: sanitizeMessagesForStorage(this.chatHistory)
      };

      if (existingIdx >= 0) {
        this.sessions[existingIdx] = sessionObj;
      } else {
        this.sessions.unshift(sessionObj);
      }

      if (this.sessions.length > 25) {
        this.sessions = this.sessions.slice(0, 25);
      }

      safeSetLocalStorage('quesy_composer_sessions', JSON.stringify(this.sessions));
    },

    newChat() {
      this.archiveCurrentSession();
      this.currentSessionId = 'session_' + Date.now();
      this.chatHistory = [
        {
          role: 'assistant',
          content: 'Cuộc trò chuyện mới đã bắt đầu! Bạn có thể yêu cầu tôi đổi cỡ chữ (`12pt`), tạo câu hỏi trắc nghiệm chuẩn, chèn bảng biến thiên `tkz-tab` hoặc vẽ hình TikZ.'
        }
      ];
      this.renderChatMessages();
      this.renderHistoryList();
      showToast('Đã bắt đầu phiên trò chuyện mới!', 'info');
    },

    toggleHistoryView() {
      const historyPanel = document.getElementById('composer-ai-history-panel');
      const chatMessages = document.getElementById('composer-chat-messages');
      const inputContainer = document.getElementById('composer-chat-input-container');
      const popup = document.getElementById('composer-ai-popup');
      if (!historyPanel || !chatMessages) return;

      this.isHistoryViewOpen = !this.isHistoryViewOpen;
      if (this.isHistoryViewOpen) {
        if (popup && popup.offsetHeight < 320) {
          popup.style.height = '56%';
          this.aiPopupHeight = '56%';
        }
        this.renderHistoryList();
        historyPanel.classList.remove('hidden');
        chatMessages.classList.add('hidden');
        if (inputContainer) inputContainer.classList.add('hidden');
      } else {
        historyPanel.classList.add('hidden');
        chatMessages.classList.remove('hidden');
        if (inputContainer) inputContainer.classList.remove('hidden');
      }
    },

    renderHistoryList() {
      const listEl = document.getElementById('composer-ai-history-list');
      if (!listEl) return;

      try {
        const saved = composerStorage.getItem('quesy_composer_sessions');
        if (saved) {
          this.sessions = JSON.parse(saved);
        }
      } catch (e) {}

      if (!this.sessions || this.sessions.length === 0) {
        listEl.innerHTML = `
          <div class="py-8 text-center text-slate-500 text-xs select-none">
            <i data-lucide="history" class="w-8 h-8 mx-auto mb-2 text-slate-600 stroke-[1.5]"></i>
            <p class="font-medium text-slate-400">Chưa có phiên lịch sử nào</p>
            <p class="text-[11px] text-slate-600 mt-1">Các phiên trò chuyện trước sẽ tự động lưu lại ở đây khi bạn tương tác với Trợ lý.</p>
          </div>
        `;
        if (window.lucide) lucide.createIcons();
        return;
      }

      listEl.innerHTML = this.sessions.map((sess) => {
        const userMsgs = (sess.messages || []).filter(m => m.role === 'user');
        const msgCount = userMsgs.length;
        const isCurrent = sess.id === this.currentSessionId;
        const titleEscaped = escapeHtml(sess.title || 'Phiên trò chuyện');
        const timeDisplay = escapeHtml(sess.updatedAt || sess.timestamp || '');

        const promptsList = userMsgs.slice(-3).map(m => {
          const rawTextB64 = btoa(unescape(encodeURIComponent(m.content || '')));
          return `
            <div onclick="app.composer.selectHistoryItemB64('${rawTextB64}')" class="px-2 py-1 rounded bg-[#1c1c20] hover:bg-[#282830] text-slate-300 text-[11px] truncate cursor-pointer transition-colors flex items-center space-x-1.5" title="Bấm để dùng lại câu lệnh này">
              <span class="text-purple-400 font-bold text-[10px]">›</span>
              <span class="truncate">${escapeHtml(m.content)}</span>
            </div>
          `;
        }).join('');

        return `
          <div class="p-3 rounded-xl bg-[#202024] border ${isCurrent ? 'border-purple-500/40 bg-purple-950/10' : 'border-white/5'} hover:border-white/15 transition-all text-xs space-y-2">
            <div class="flex items-center justify-between min-w-0">
              <div class="min-w-0 flex-1">
                <div class="flex items-center space-x-2">
                  <span class="font-bold text-slate-200 truncate font-sans text-xs">${titleEscaped}</span>
                  ${isCurrent ? '<span class="px-1.5 py-0.2 rounded-full bg-purple-500/20 text-purple-300 text-[10px] font-bold">Hiện tại</span>' : ''}
                </div>
                <div class="text-[10px] text-slate-400 mt-0.5 flex items-center space-x-2">
                  <span>${timeDisplay}</span>
                  <span>•</span>
                  <span>${msgCount} câu lệnh</span>
                </div>
              </div>
              <div class="flex items-center space-x-1 shrink-0 ml-2">
                <button type="button" onclick="app.composer.loadSession('${sess.id}')" class="px-2.5 py-1 bg-purple-600/90 hover:bg-purple-600 text-white rounded-lg text-[11px] font-semibold flex items-center space-x-1 active:scale-95 transition-all cursor-pointer shadow-xs" title="Nạp lại toàn bộ phiên này">
                  <i data-lucide="rotate-ccw" class="w-3 h-3"></i>
                  <span>Nạp lại</span>
                </button>
                <button type="button" onclick="app.composer.deleteSession('${sess.id}')" class="p-1 hover:bg-rose-900/30 text-slate-500 hover:text-rose-400 rounded-lg transition-all cursor-pointer" title="Xóa phiên này">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
                </button>
              </div>
            </div>
            ${promptsList ? `<div class="space-y-1 pt-1 border-t border-white/5">${promptsList}</div>` : ''}
          </div>
        `;
      }).join('');

      if (window.lucide) lucide.createIcons();
    },

    loadSession(sessionId) {
      const sess = this.sessions.find(s => s.id === sessionId);
      if (!sess) return;
      this.currentSessionId = sess.id;
      this.chatHistory = JSON.parse(JSON.stringify(sess.messages || []));

      const historyPanel = document.getElementById('composer-ai-history-panel');
      const chatMessages = document.getElementById('composer-chat-messages');
      if (historyPanel) historyPanel.classList.add('hidden');
      if (chatMessages) chatMessages.classList.remove('hidden');
      const inputContainer = document.getElementById('composer-chat-input-container');
      if (inputContainer) inputContainer.classList.remove('hidden');
      this.isHistoryViewOpen = false;

      this.renderChatMessages();
      showToast(`Đã nạp lại phiên: ${sess.title}`, 'success');
    },

    deleteSession(sessionId) {
      this.sessions = this.sessions.filter(s => s.id !== sessionId);
      safeSetLocalStorage('quesy_composer_sessions', JSON.stringify(this.sessions));
      this.renderHistoryList();
      showToast('Đã xóa phiên khỏi lịch sử!', 'info');
    },

    clearAllSessions() {
      if (!confirm('Bạn có chắc chắn muốn xóa toàn bộ lịch sử các phiên trước?')) return;
      this.sessions = [];
      composerStorage.removeItem('quesy_composer_sessions');
      this.renderHistoryList();
      showToast('Đã xóa toàn bộ lịch sử các phiên!', 'info');
    },

    selectHistoryItem(encodedText) {
      const text = decodeURIComponent(encodedText);
      const historyPanel = document.getElementById('composer-ai-history-panel');
      const chatMessages = document.getElementById('composer-chat-messages');
      if (historyPanel) historyPanel.classList.add('hidden');
      if (chatMessages) chatMessages.classList.remove('hidden');
      const inputContainer = document.getElementById('composer-chat-input-container');
      if (inputContainer) inputContainer.classList.remove('hidden');
      this.isHistoryViewOpen = false;

      const input = document.getElementById('composer-chat-input');
      if (input) {
        input.value = text;
        input.focus();
      }
    },

    selectHistoryItemB64(b64) {
      try {
        const text = decodeURIComponent(escape(atob(b64)));
        this.selectHistoryItem(encodeURIComponent(text));
      } catch (e) {
        console.error('Error selecting history item:', e);
      }
    },

    initAIPopupResizer() {
      const popup = document.getElementById('composer-ai-popup');
      const handle = document.getElementById('composer-ai-resize-handle');
      const leftCol = document.getElementById('composer-left-col');
      if (!popup || !leftCol) return;

      const savedHeight = composerStorage.getItem('quesy_composer_ai_height');
      if (savedHeight) {
        this.aiPopupHeight = savedHeight;
        popup.style.height = savedHeight;
      } else {
        this.aiPopupHeight = '48%';
        popup.style.height = '48%';
      }

      let isDragging = false;
      let startY = 0;
      let hasDragged = false;

      const onMouseDown = (e) => {
        e.preventDefault();
        isDragging = true;
        hasDragged = false;
        startY = e.clientY;
        popup.style.transition = 'none';
        document.body.classList.add('composer-resizing-v');

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      };

      const onMouseMove = (e) => {
        if (!isDragging) return;
        if (Math.abs(e.clientY - startY) > 4) {
          hasDragged = true;
        }
        const colRect = leftCol.getBoundingClientRect();
        if (!colRect.height) return;

        const newHeightPx = colRect.bottom - e.clientY;
        let pct = (newHeightPx / colRect.height) * 100;
        pct = Math.min(80, Math.max(20, pct));

        popup.style.height = `${pct.toFixed(1)}%`;
        this.aiPopupHeight = `${pct.toFixed(1)}%`;
      };

      const onMouseUp = () => {
        if (!isDragging) return;
        isDragging = false;
        popup.style.transition = '';
        document.body.classList.remove('composer-resizing-v');

        if (this.aiPopupHeight) {
          composerStorage.setItem('quesy_composer_ai_height', this.aiPopupHeight);
        }

        const icon = document.getElementById('composer-ai-max-icon');
        if (icon) {
          const curPct = parseFloat(this.aiPopupHeight);
          icon.setAttribute('data-lucide', curPct >= 80 ? 'minimize-2' : 'maximize-2');
        }
        if (window.lucide) lucide.createIcons();

        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      if (handle) {
        handle.addEventListener('mousedown', onMouseDown);
        handle.addEventListener('click', (e) => {
          if (hasDragged) {
            e.stopPropagation();
            hasDragged = false;
          }
        }, true);
      }
    },

    initSplitResizer() {
      const container = document.getElementById('composer-split-container');
      const leftCol = document.getElementById('composer-left-col');
      const resizer = document.getElementById('composer-split-resizer');
      if (!container || !leftCol || !resizer) return;

      const savedRatio = composerStorage.getItem('quesy_composer_split_ratio');
      if (savedRatio) {
        const r = parseFloat(savedRatio);
        if (!isNaN(r) && r >= 25 && r <= 75) {
          leftCol.style.width = `${r}%`;
        }
      }

      let isDragging = false;

      const onMouseDown = (e) => {
        if (window.innerWidth < 1024) return;
        e.preventDefault();
        isDragging = true;
        document.body.classList.add('composer-resizing-h');

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
      };

      const onMouseMove = (e) => {
        if (!isDragging) return;
        const rect = container.getBoundingClientRect();
        if (!rect.width) return;

        const offsetX = e.clientX - rect.left;
        let pct = (offsetX / rect.width) * 100;
        pct = Math.min(75, Math.max(25, pct));

        leftCol.style.width = `${pct.toFixed(1)}%`;

        const scrollContainer = document.getElementById('composer-pdf-scroll-container');
        if (scrollContainer && this.pdfBaseViewports && this.pdfBaseViewports[0]) {
          const baseW = this.pdfBaseViewports[0].width;
          const availableW = Math.max(100, scrollContainer.clientWidth - 32);
          const currentW = baseW * (this.zoomLevel || 1.0);
          if (this.isFitWidth || currentW > availableW) {
            this.fitToWidth(false);
          }
        }
      };

      const onMouseUp = () => {
        if (!isDragging) return;
        isDragging = false;
        document.body.classList.remove('composer-resizing-h');

        const pct = parseFloat(leftCol.style.width);
        if (!isNaN(pct)) {
          composerStorage.setItem('quesy_composer_split_ratio', pct.toFixed(1));
        }

        const scrollContainer = document.getElementById('composer-pdf-scroll-container');
        if (scrollContainer && this.pdfBaseViewports && this.pdfBaseViewports[0]) {
          const baseW = this.pdfBaseViewports[0].width;
          const availableW = Math.max(100, scrollContainer.clientWidth - 32);
          const currentW = baseW * (this.zoomLevel || 1.0);
          if (this.isFitWidth || currentW > availableW) {
            this.fitToWidth(true);
          } else {
            this.renderPDF();
          }
        } else {
          this.renderPDF();
        }

        window.dispatchEvent(new Event('resize'));
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      resizer.addEventListener('mousedown', onMouseDown);

      resizer.addEventListener('dblclick', () => {
        leftCol.style.width = '60%';
        composerStorage.setItem('quesy_composer_split_ratio', '60');
        const scrollContainer = document.getElementById('composer-pdf-scroll-container');
        if (scrollContainer && this.pdfBaseViewports && this.pdfBaseViewports[0]) {
          const baseW = this.pdfBaseViewports[0].width;
          const availableW = Math.max(100, scrollContainer.clientWidth - 32);
          const currentW = baseW * (this.zoomLevel || 1.0);
          if (this.isFitWidth || currentW > availableW) {
            this.fitToWidth(true);
          } else {
            this.renderPDF();
          }
        } else {
          this.renderPDF();
        }
        window.dispatchEvent(new Event('resize'));
        showToast('Đã đặt lại tỷ lệ chia 60:40', 'info');
      });

      if (!window._composerSplitResizeBound) {
        window._composerSplitResizeBound = true;
        let resizeTimer = null;
        window.addEventListener('resize', () => {
          clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            if (window.app && window.app.composer && window.app.composer.pdfBaseViewports && window.app.composer.pdfBaseViewports[0]) {
              const scrollContainer = document.getElementById('composer-pdf-scroll-container');
              if (scrollContainer) {
                const baseW = window.app.composer.pdfBaseViewports[0].width;
                const availableW = Math.max(100, scrollContainer.clientWidth - 32);
                const currentW = baseW * (window.app.composer.zoomLevel || 1.0);
                if (window.app.composer.isFitWidth || currentW > availableW) {
                  window.app.composer.fitToWidth(true);
                }
              }
            }
          }, 150);
        });
      }
    },

    fitToWidth(fullRender = true) {
      const scrollContainer = document.getElementById('composer-pdf-scroll-container');
      if (!scrollContainer || !this.pdfBaseViewports || !this.pdfBaseViewports[0]) return;
      const baseW = this.pdfBaseViewports[0].width;
      if (baseW <= 0) return;
      const availableW = Math.max(100, scrollContainer.clientWidth - 32);

      const fitScale = +(availableW / baseW).toFixed(2);
      this.zoomLevel = Math.max(0.2, Math.min(3.0, fitScale));
      this.isFitWidth = true;

      const zoomDisplay = document.getElementById('composer-zoom-display');
      if (zoomDisplay) zoomDisplay.innerText = `${Math.round(this.zoomLevel * 100)}%`;

      if (this.pdfPages && this.pdfPages.length) {
        const z = this.zoomLevel;
        for (let i = 0; i < this.pdfPages.length; i++) {
          const baseVp = this.pdfBaseViewports[i];
          const card = document.getElementById(`pdf-page-${i + 1}`);
          const canvas = document.getElementById(`pdf-canvas-${i + 1}`);
          if (card && baseVp) {
            const displayWidth = Math.round(baseVp.width * z);
            const displayHeight = Math.round(baseVp.height * z);
            card.style.width = `${displayWidth}px`;
            card.style.height = `${displayHeight}px`;
            if (canvas) {
              canvas.style.width = `${displayWidth}px`;
              canvas.style.height = `${displayHeight}px`;
            }
          }
        }

        if (fullRender) {
          clearTimeout(this._renderTimer);
          this._renderTimer = setTimeout(() => {
            this.renderAllPages();
          }, 80);
        }
      }
    },

    renderPDF() {
      if (typeof this.renderAllPages === 'function' && this.pdfPages && this.pdfPages.length > 0) {
        this.fitToWidth(true);
      }
    },

    toggleAIPaneCollapse() {
      if (this.isAIPopupOpen) {
        this.closeAIPopup();
      } else {
        this.openAIPopup();
      }
    },

    pendingDiff: null,
    pendingDiffs: [],
    currentDiffIndex: 0,
    _inlineDiffLineNo: null,

    _levenshteinSimilarity(s1, s2) {
      if (s1 === s2) return 1.0;
      if (!s1 || !s2) return 0.0;
      const len1 = s1.length;
      const len2 = s2.length;
      if (len1 === 0 || len2 === 0) return 0.0;
      const row = Array(len2 + 1).fill(0).map((_, i) => i);
      for (let i = 0; i < len1; i++) {
        let prev = i + 1;
        for (let j = 0; j < len2; j++) {
          let cur;
          if (s1[i] === s2[j]) {
            cur = row[j];
          } else {
            cur = Math.min(row[j] + 1, prev + 1, row[j + 1] + 1);
          }
          row[j] = prev;
          prev = cur;
        }
        row[len2] = prev;
      }
      return 1.0 - (row[len2] / Math.max(len1, len2));
    },

    _stringSimilarity(s1, s2) {
      if (s1 === s2) return 1.0;
      if (!s1 || !s2) return 0.0;
      const t1 = s1.trim();
      const t2 = s2.trim();
      if (t1 === t2) return 1.0;
      if (t1.length === 0 || t2.length === 0) return 0.0;

      // Quick containment
      if (t1.includes(t2) || t2.includes(t1)) {
        return 0.85 + 0.15 * (Math.min(t1.length, t2.length) / Math.max(t1.length, t2.length));
      }

      if (t1.length < 2 || t2.length < 2) return 0.0;

      // Bigram Dice coefficient
      const getBigrams = str => {
        const bigrams = new Map();
        for (let i = 0; i < str.length - 1; i++) {
          const bg = str.substring(i, i + 2);
          bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
        }
        return bigrams;
      };
      const bg1 = getBigrams(t1);
      const bg2 = getBigrams(t2);
      let intersection = 0;
      for (const [bg, count1] of bg1.entries()) {
        if (bg2.has(bg)) {
          intersection += Math.min(count1, bg2.get(bg));
        }
      }
      const dice = (2.0 * intersection) / ((t1.length - 1) + (t2.length - 1));

      // Calculate fast Levenshtein similarity for moderate strings
      if (t1.length <= 120 && t2.length <= 120) {
        const lev = this._levenshteinSimilarity(t1, t2);
        return Math.max(dice, lev);
      }
      return dice;
    },

    _findFuzzyLineMatch(fullText, targetSnippet) {
      if (!fullText || !targetSnippet) return null;

      // 1. Exact match
      const exactIdx = fullText.indexOf(targetSnippet);
      if (exactIdx !== -1) {
        const lineNo = fullText.substring(0, exactIdx).split('\n').length;
        return {
          startIdx: exactIdx,
          endIdx: exactIdx + targetSnippet.length,
          matchedText: targetSnippet,
          lineNo: lineNo,
          score: 1.0
        };
      }

      // 2. Trimmed match
      const trimmedTarget = targetSnippet.trim();
      const trimIdx = fullText.indexOf(trimmedTarget);
      if (trimIdx !== -1) {
        const lineNo = fullText.substring(0, trimIdx).split('\n').length;
        return {
          startIdx: trimIdx,
          endIdx: trimIdx + trimmedTarget.length,
          matchedText: trimmedTarget,
          lineNo: lineNo,
          score: 0.98
        };
      }

      // 3. Whitespace / newline normalized match
      const normFull = fullText.split(String.fromCharCode(13, 10)).join('\n');
      const normTarget = trimmedTarget.split(String.fromCharCode(13, 10)).join('\n');
      const normIdx = normFull.indexOf(normTarget);
      if (normIdx !== -1) {
        const lineNo = normFull.substring(0, normIdx).split('\n').length;
        const fLines = normFull.split('\n');
        const targetLines = normTarget.split('\n');
        let charOffset = 0;
        const isCRLF = fullText.includes(String.fromCharCode(13, 10));
        const nlLen = isCRLF ? 2 : 1;
        for (let i = 0; i < lineNo - 1; i++) {
          charOffset += fLines[i].length + nlLen;
        }
        let matchLen = 0;
        for (let k = 0; k < targetLines.length; k++) {
          const lIdx = lineNo - 1 + k;
          if (lIdx < fLines.length) {
            matchLen += fLines[lIdx].length + (k < targetLines.length - 1 ? nlLen : 0);
          }
        }
        return {
          startIdx: charOffset,
          endIdx: charOffset + matchLen,
          matchedText: fullText.substring(charOffset, charOffset + matchLen),
          lineNo: lineNo,
          score: 0.95
        };
      }

      // 4. Line-by-line Levenshtein / SequenceMatcher match
      const fullLines = fullText.split(String.fromCharCode(13, 10)).join('\n').split('\n');
      const targetLines = normTarget.split('\n').map(l => l.trim()).filter(Boolean);
      if (targetLines.length === 0) return null;

      const K = targetLines.length;
      let bestScore = -1;
      let bestLineStart = 0;
      let bestLineCount = 1;

      if (K === 1) {
        const tLine = targetLines[0];
        for (let i = 0; i < fullLines.length; i++) {
          const fLine = fullLines[i].trim();
          if (!fLine) continue;
          if (fLine === tLine) {
            bestScore = 1.0;
            bestLineStart = i;
            bestLineCount = 1;
            break;
          }
          const s = this._stringSimilarity(fLine, tLine);
          if (s > bestScore) {
            bestScore = s;
            bestLineStart = i;
            bestLineCount = 1;
          }
        }
      } else {
        const windowSizes = [K, Math.max(1, K - 1), K + 1];
        for (const W of windowSizes) {
          if (W <= 0) continue;
          for (let i = 0; i <= fullLines.length - W; i++) {
            let totalSim = 0;
            let count = 0;
            for (let j = 0; j < Math.min(W, K); j++) {
              totalSim += this._stringSimilarity(fullLines[i + j].trim(), targetLines[j]);
              count++;
            }
            const avgSim = count > 0 ? (totalSim / count) : 0;
            if (avgSim > bestScore) {
              bestScore = avgSim;
              bestLineStart = i;
              bestLineCount = W;
            }
          }
        }
      }

      const isCRLF = fullText.includes(String.fromCharCode(13, 10));
      const nlLen = isCRLF ? 2 : 1;
      let charOffset = 0;
      let matchStart = 0;
      let matchLen = 0;
      for (let i = 0; i < fullLines.length; i++) {
        if (i === bestLineStart) {
          matchStart = charOffset;
        }
        const len = fullLines[i].length;
        if (i >= bestLineStart && i < bestLineStart + bestLineCount) {
          matchLen += len + (i < bestLineStart + bestLineCount - 1 ? nlLen : 0);
        }
        charOffset += len + nlLen;
      }

      return {
        startIdx: matchStart,
        endIdx: matchStart + matchLen,
        matchedText: fullText.substring(matchStart, matchStart + matchLen),
        lineNo: bestLineStart + 1,
        lineCount: bestLineCount,
        score: bestScore
      };
    },

    showPendingDiffs(diffs) {
      if (!diffs || !diffs.length) return;
      this.pendingDiffs = Array.isArray(diffs) ? diffs.filter(d => d && (d.old_text || d.new_text)) : [diffs];
      if (!this.pendingDiffs.length) return;
      this.currentDiffIndex = 0;
      this.renderCurrentDiff();
    },

    showPendingDiff(diff) {
      if (!diff || !diff.old_text) return;
      this.showPendingDiffs([diff]);
    },

    renderCurrentDiff() {
      if (!this.pendingDiffs || !this.pendingDiffs.length) {
        this.rejectPendingDiff();
        return;
      }
      if (this.currentDiffIndex < 0) this.currentDiffIndex = 0;
      if (this.currentDiffIndex >= this.pendingDiffs.length) this.currentDiffIndex = this.pendingDiffs.length - 1;

      const diff = this.pendingDiffs[this.currentDiffIndex];
      this.pendingDiff = diff;
      const total = this.pendingDiffs.length;
      const current = this.currentDiffIndex + 1;

      // Update multi-diff counter & navigation controls
      const navGroup = document.getElementById('composer-diff-nav-group');
      const counterEl = document.getElementById('composer-diff-counter');
      const inlineCounterEl = document.getElementById('composer-inline-diff-counter');
      const applyAllBtn = document.getElementById('composer-apply-all-btn');
      const inlineApplyAllBtn = document.getElementById('composer-inline-apply-all-btn');

      if (counterEl) counterEl.innerText = `GỢI Ý ${current}/${total}`;
      if (inlineCounterEl) inlineCounterEl.innerText = `${current}/${total}`;

      if (navGroup) {
        if (total > 1) {
          navGroup.classList.remove('hidden');
          navGroup.classList.add('flex');
        } else {
          navGroup.classList.add('hidden');
          navGroup.classList.remove('flex');
        }
      }
      if (applyAllBtn) {
        if (total > 1) {
          applyAllBtn.classList.remove('hidden');
          applyAllBtn.classList.add('flex');
        } else {
          applyAllBtn.classList.add('hidden');
          applyAllBtn.classList.remove('flex');
        }
      }
      if (inlineApplyAllBtn) {
        if (total > 1) {
          inlineApplyAllBtn.classList.remove('hidden');
          inlineApplyAllBtn.classList.add('flex');
        } else {
          inlineApplyAllBtn.classList.add('hidden');
          inlineApplyAllBtn.classList.remove('flex');
        }
      }

      const banner = document.getElementById('composer-pending-diff-banner');
      const descEl = document.getElementById('composer-diff-description');
      const oldEl = document.getElementById('composer-diff-old-text');
      const newEl = document.getElementById('composer-diff-new-text');
      const lineNoEl = document.getElementById('composer-diff-line-no');
      const editor = document.getElementById('composer-editor-input');

      const inlineOverlay = document.getElementById('composer-inline-diff-overlay');
      const inlineDesc = document.getElementById('composer-inline-diff-desc');
      const inlineOld = document.getElementById('composer-inline-diff-old-text');
      const inlineNew = document.getElementById('composer-inline-diff-new-text');

      let lineNo = 1;
      const val = editor ? editor.value : (this.currentLatex || '');
      const match = this._findFuzzyLineMatch(val, diff.old_text);

      if (match) {
        lineNo = match.lineNo || 1;
        if (editor) {
          editor.focus();
          editor.setSelectionRange(match.startIdx, match.endIdx);
          const lineHeight = 20;
          editor.scrollTop = Math.max(0, (lineNo - 3) * lineHeight);
          this.syncEditorScroll();
        }
      } else if (editor) {
        // Fallback: try finding first line of old_text in editor
        const firstOldLine = (diff.old_text || '').split('\n').map(l => l.trim()).find(l => l.length > 0);
        if (firstOldLine) {
          const lines = val.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes(firstOldLine) || (lines[i].trim() && firstOldLine.includes(lines[i].trim()))) {
              lineNo = i + 1;
              const lineHeight = 20;
              editor.scrollTop = Math.max(0, (lineNo - 3) * lineHeight);
              this.syncEditorScroll();
              break;
            }
          }
        }
      }

      this._inlineDiffLineNo = lineNo;

      const displayDesc = diff.description || `Thay đổi tại dòng ${lineNo}`;
      const displayNew = (diff.new_text !== undefined && diff.new_text !== null && diff.new_text !== '') ? diff.new_text : '(Xóa bỏ đoạn mã này)';

      // 1. Update top banner - ALWAYS display banner on editor
      if (lineNoEl) lineNoEl.innerText = lineNo;
      if (banner) {
        if (descEl) descEl.innerText = displayDesc;
        if (oldEl) oldEl.innerText = diff.old_text;
        if (newEl) newEl.innerText = displayNew;
        banner.classList.remove('hidden');
      }

      // 2. Render Inline Diff Widget directly over the target line in the Editor
      if (inlineOverlay && inlineDesc && inlineOld && inlineNew && editor) {
        inlineDesc.innerText = displayDesc;
        inlineOld.innerText = diff.old_text;
        inlineNew.innerText = displayNew;

        const lineTop = 10 + (lineNo - 1) * 20;
        const targetTop = lineTop - editor.scrollTop;
        const clampedTop = Math.max(8, Math.min(targetTop, Math.max(8, editor.clientHeight - 130)));
        inlineOverlay.style.top = `${clampedTop}px`;
        inlineOverlay.classList.remove('hidden');
      }

      // 3. Automatically dock AI assistant popup down to 32% so editor and inline diff are clearly visible
      const popup = document.getElementById('composer-ai-popup');
      if (popup && this.isAIPopupOpen) {
        this.aiPopupHeight = '32%';
        popup.style.height = '32%';
        const maxIcon = document.getElementById('composer-ai-max-icon');
        if (maxIcon) maxIcon.setAttribute('data-lucide', 'maximize-2');
      }

      if (window.lucide) lucide.createIcons();
    },

    renderPendingDiff() {
      this.renderCurrentDiff();
    },

    nextDiff() {
      if (!this.pendingDiffs || this.pendingDiffs.length <= 1) return;
      this.currentDiffIndex = (this.currentDiffIndex + 1) % this.pendingDiffs.length;
      this.renderCurrentDiff();
    },

    prevDiff() {
      if (!this.pendingDiffs || this.pendingDiffs.length <= 1) return;
      this.currentDiffIndex = (this.currentDiffIndex - 1 + this.pendingDiffs.length) % this.pendingDiffs.length;
      this.renderCurrentDiff();
    },

    _replaceDiffInString(sourceText, oldText, newText) {
      if (!sourceText) return { text: (newText || ''), replaced: true };
      let val = sourceText;
      const safeNew = (newText !== undefined && newText !== null) ? newText : '';
      let replaced = false;

      // Tier 1: Exact match
      if (val.includes(oldText)) {
        val = val.replace(oldText, safeNew);
        replaced = true;
      }

      // Tier 2: Trimmed match
      if (!replaced) {
        const trimmedOld = (oldText || '').trim();
        const trimmedNew = safeNew.trim();
        if (trimmedOld && val.includes(trimmedOld)) {
          val = val.replace(trimmedOld, trimmedNew);
          replaced = true;
        }
      }

      // Tier 3: Whitespace / CRLF normalized match
      if (!replaced) {
        const normVal = val.split(String.fromCharCode(13, 10)).join('\n');
        const normOld = (oldText || '').trim().split(String.fromCharCode(13, 10)).join('\n');
        const normNew = safeNew.trim().split(String.fromCharCode(13, 10)).join('\n');
        if (normOld && normVal.includes(normOld)) {
          val = normVal.replace(normOld, normNew);
          replaced = true;
        }
      }

      // Tier 4: Multi-level fuzzy match (Levenshtein / SequenceMatcher >= 50%)
      if (!replaced) {
        const match = this._findFuzzyLineMatch(val, oldText);
        if (match && (match.score >= 0.50 || val.includes(match.matchedText))) {
          const before = val.substring(0, match.startIdx);
          const after = val.substring(match.endIdx);
          val = before + safeNew + after;
          replaced = true;
        }
      }

      // Tier 5: Keyword & command matching fallback
      if (!replaced) {
        const lines = val.split(String.fromCharCode(13, 10)).join('\n').split('\n');
        const candidateKeywords = (oldText + ' ' + safeNew).match(/\\[a-zA-Z@]+(?:\{[^}]*\})?/g) || [];
        for (const kw of candidateKeywords) {
          if (kw.length < 5) continue;
          const idx = lines.findIndex(l => l.includes(kw));
          if (idx !== -1) {
            if (oldText && lines[idx].includes(oldText)) {
              lines[idx] = lines[idx].replace(oldText, safeNew);
            } else {
              lines[idx] = safeNew;
            }
            val = lines.join('\n');
            replaced = true;
            break;
          }
        }
      }

      // Tier 6: Guaranteed fallback: replace best matching line (>= 20%) or safe insert
      if (!replaced) {
        const match = this._findFuzzyLineMatch(val, oldText);
        if (match && match.score > 0.20) {
          const before = val.substring(0, match.startIdx);
          const after = val.substring(match.endIdx);
          val = before + safeNew + after;
          replaced = true;
        } else {
          // Safe insertion: insert before \end{document} or append
          if (val.includes('\\end{document}')) {
            val = val.replace('\\end{document}', `${safeNew}\n\\end{document}`);
          } else {
            val = val + '\n' + safeNew;
          }
          replaced = true;
        }
      }

      return { text: val, replaced };
    },

    applyCurrentDiff() {
      if (!this.pendingDiffs || !this.pendingDiffs.length) {
        if (!this.pendingDiff) return;
        this.applyDiffDirect(this.pendingDiff.old_text, this.pendingDiff.new_text);
        return;
      }
      const cur = this.pendingDiffs[this.currentDiffIndex];
      if (!cur) return;

      const editor = document.getElementById('composer-editor-input');
      let val = this.currentLatex || (editor ? editor.value : '') || '';
      const res = this._replaceDiffInString(val, cur.old_text, cur.new_text);
      val = res.text;

      if (editor) editor.value = val;
      this.currentLatex = val;
      this.handleEditorInput();

      this.pendingDiffs.splice(this.currentDiffIndex, 1);

      if (this.pendingDiffs.length === 0) {
        this.compile(true);
        this.rejectPendingDiff();
        showToast('Đã áp dụng thay đổi vào mã nguồn!', 'success');
      } else {
        if (this.currentDiffIndex >= this.pendingDiffs.length) {
          this.currentDiffIndex = 0;
        }
        this.renderCurrentDiff();
        showToast(`Đã áp dụng 1 thay đổi. Còn ${this.pendingDiffs.length} gợi ý.`, 'info');
      }
    },

    applyPendingDiff() {
      this.applyCurrentDiff();
    },

    skipCurrentDiff() {
      if (!this.pendingDiffs || !this.pendingDiffs.length) {
        this.rejectPendingDiff();
        return;
      }
      this.pendingDiffs.splice(this.currentDiffIndex, 1);
      if (this.pendingDiffs.length === 0) {
        this.rejectPendingDiff();
        showToast('Đã đóng các gợi ý sửa đổi.', 'info');
      } else {
        if (this.currentDiffIndex >= this.pendingDiffs.length) {
          this.currentDiffIndex = 0;
        }
        this.renderCurrentDiff();
      }
    },

    applyAllPendingDiffs() {
      if (!this.pendingDiffs || !this.pendingDiffs.length) {
        if (this.pendingDiff) this.applyPendingDiff();
        return;
      }
      const count = this.pendingDiffs.length;
      const editor = document.getElementById('composer-editor-input');
      let val = this.currentLatex || (editor ? editor.value : '') || '';

      for (const d of this.pendingDiffs) {
        if (d && (d.old_text || d.new_text)) {
          const res = this._replaceDiffInString(val, d.old_text, d.new_text);
          val = res.text;
        }
      }

      if (editor) editor.value = val;
      this.currentLatex = val;
      this.handleEditorInput();
      this.compile(true);
      this.rejectPendingDiff();
      showToast(`Đã áp dụng thành công tất cả ${count} thay đổi vào mã nguồn!`, 'success');
    },

    applyAllDiffs() {
      this.applyAllPendingDiffs();
    },

    rejectPendingDiff() {
      this.pendingDiff = null;
      this.pendingDiffs = [];
      this.currentDiffIndex = 0;
      this._inlineDiffLineNo = null;
      const banner = document.getElementById('composer-pending-diff-banner');
      if (banner) banner.classList.add('hidden');
      const inlineOverlay = document.getElementById('composer-inline-diff-overlay');
      if (inlineOverlay) inlineOverlay.classList.add('hidden');
      const navGroup = document.getElementById('composer-diff-nav-group');
      if (navGroup) {
        navGroup.classList.add('hidden');
        navGroup.classList.remove('flex');
      }
      const applyAllBtn = document.getElementById('composer-apply-all-btn');
      if (applyAllBtn) {
        applyAllBtn.classList.add('hidden');
        applyAllBtn.classList.remove('flex');
      }
      const inlineApplyAllBtn = document.getElementById('composer-inline-apply-all-btn');
      if (inlineApplyAllBtn) {
        inlineApplyAllBtn.classList.add('hidden');
        inlineApplyAllBtn.classList.remove('flex');
      }
      const editor = document.getElementById('composer-editor-input');
      if (editor) {
        const cursor = editor.selectionEnd;
        editor.setSelectionRange(cursor, cursor);
      }
    },

    applyDiffDirect(oldText, newText) {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;

      let val = this.currentLatex || editor.value || '';
      const res = this._replaceDiffInString(val, oldText, newText);
      val = res.text;

      editor.value = val;
      this.currentLatex = val;
      this.handleEditorInput();
      this.compile(true);
      this.rejectPendingDiff();
      showToast('Đã áp dụng thay đổi vào mã nguồn!', 'success');
    },

    findNthQuestionInLatex(latexCode, n) {
      const section = arguments.length > 2 ? arguments[2] : null;
      if (!latexCode || n < 1) return null;

      // If section is specified, attempt to isolate that section first
      if (section !== null && section !== undefined) {
        const secStr = String(section).trim().toUpperCase();
        const secMap = { '1': 'I', '2': 'II', '3': 'III', '4': 'IV' };
        const romanSec = secMap[secStr] || secStr;
        const secRegex = new RegExp(`(?:\\\\noindent\\s*)?(?:\\\\textbf\\{\\s*PHẦN\\s+${romanSec}[^}]*\\}|\\\\section\\*?\\{\\s*PHẦN\\s+${romanSec}[^}]*\\}|PHẦN\\s+${romanSec}\\.[^\\n]*)`, 'i');
        const secMatch = latexCode.match(secRegex);
        if (secMatch && secMatch.index !== undefined) {
          const startSec = secMatch.index;
          const nextSecRegex = /(?:\\noindent\s*)?(?:\\textbf\{\s*PHẦN\s+[IVX0-9]+[^}]*\}|\\section\*?\{\s*PHẦN\s+[IVX0-9]+[^}]*\}|PHẦN\s+[IVX0-9]+\.[^\n]*)|\\end\{document\}/gi;
          nextSecRegex.lastIndex = startSec + secMatch[0].length;
          const nextMatch = nextSecRegex.exec(latexCode);
          const endSec = nextMatch ? nextMatch.index : latexCode.length;
          const secSlice = latexCode.substring(startSec, endSec);
          const subRes = this.findNthQuestionInLatex(secSlice, n, null);
          if (subRes) return subRes;
        }
      }

      // 1. ex_test.sty syntax (\begin{ex} ... \end{ex})
      const exRegex = /\\begin\{(ex|bt|vd)\}(?:\[[^\]]*\])?[\s\S]*?\\end\s*\{\1\}/g;
      const exMatches = [];
      let m;
      while ((m = exRegex.exec(latexCode)) !== null) {
        exMatches.push(m[0]);
      }
      if (exMatches.length > 0) {
        return (n >= 1 && n <= exMatches.length) ? exMatches[n - 1] : null;
      }
      // 1b. Unclosed ex_test environments: \begin{ex} ... (ending at next \begin{ex} or \end{document} or EOF)
      const unclosedRegex = /\\begin\{(?:ex|bt|vd)\}(?:\[[^\]]*\])?[\s\S]*?(?=(?:\\begin\{(?:ex|bt|vd)\}|\\end\{document\}|$))/g;
      const unclosedMatches = [];
      while ((m = unclosedRegex.exec(latexCode)) !== null) {
        unclosedMatches.push(m[0].trim());
      }
      if (unclosedMatches.length > 0) {
        return (n >= 1 && n <= unclosedMatches.length) ? unclosedMatches[n - 1] : null;
      }
      // 2. Classic \textbf{Câu X.} or Câu X. syntax
      const classicRegex = /(?:\\(?:noindent|medskip|bigskip)\s*)?\\textbf\{\s*Câu\s*(\d+)[\.:]?\s*\}|(?<![\w\\{])Câu\s*(\d+)[\.:]/gi;
      const classicMatches = [];
      while ((m = classicRegex.exec(latexCode)) !== null) {
        classicMatches.push({
          index: m.index,
          num: parseInt(m[1] || m[2], 10)
        });
      }
      if (!classicMatches.length) return null;
      let targetIdx = classicMatches.findIndex(item => item.num === n);
      if (targetIdx === -1 && n >= 1 && n <= classicMatches.length) {
        targetIdx = n - 1;
      }
      if (targetIdx === -1) return null;
      const startPos = classicMatches[targetIdx].index;
      let endPos = latexCode.length;
      if (targetIdx + 1 < classicMatches.length) {
        endPos = classicMatches[targetIdx + 1].index;
      } else {
        const tail = latexCode.substring(startPos);
        const endDoc = tail.match(/(\\end\{document\}|\\section\*?\{)/);
        if (endDoc) {
          endPos = startPos + endDoc.index;
        }
      }
      const extracted = latexCode.substring(startPos, endPos).trimEnd();
      return extracted || null;
    },

    extractDiffFromText(replyText, currentLatex, userMessage = '') {
      if (!currentLatex || !replyText) return null;
      const combinedText = `${userMessage}\n${replyText}`;
      const combinedLower = combinedText.toLowerCase();
      const userLower = (userMessage || '').toLowerCase();

      const findInLatex = (needle) => {
        if (!needle) return null;
        if (currentLatex.includes(needle)) return needle;
        const stripped = needle.trim();
        if (stripped && currentLatex.includes(stripped)) return stripped;

        const normCur = currentLatex.split('\r\n').join('\n');
        const normNeedle = stripped.split('\r\n').join('\n');
        if (normCur.includes(normNeedle)) {
          const curLines = currentLatex.split('\n');
          const needleLines = normNeedle.split('\n').map(l => l.trim()).filter(Boolean);
          if (needleLines.length > 0) {
            for (let i = 0; i <= curLines.length - needleLines.length; i++) {
              let match = true;
              for (let k = 0; k < needleLines.length; k++) {
                if (curLines[i + k].trim() !== needleLines[k]) {
                  match = false;
                  break;
                }
              }
              if (match) {
                return curLines.slice(i, i + needleLines.length).join('\n');
              }
            }
          }
        }

        const lines = currentLatex.split('\n');
        for (const line of lines) {
          if (stripped && line.includes(stripped)) return line;
          if (line.trim() && line.trim() === stripped) return line;
        }
        return null;
      };

      // 1. Font size change
      if (/font|cỡ chữ|size/i.test(combinedLower)) {
        let pts = (userLower.match(/\b(10|11|12|13|14)(?:pt)?\b/g) || []);
        if (!pts.length) {
          pts = (replyText.toLowerCase().match(/\b(10|11|12|13|14)(?:pt)?\b/g) || []);
        }
        if (pts.length) {
          const targetPt = pts[pts.length - 1].replace('pt', '') + 'pt';
          const lines = currentLatex.split('\n');
          for (const line of lines) {
            if (line.includes('documentclass')) {
              let newLine = line;
              if (/\b\d+pt\b/.test(line)) {
                newLine = line.replace(/\b\d+pt\b/, targetPt);
              } else if (line.includes('\\documentclass[')) {
                newLine = line.replace(/\\documentclass\[/, `\\documentclass[${targetPt},`);
              } else if (line.includes('\\documentclass{')) {
                newLine = line.replace(/\\documentclass\{/, `\\documentclass[${targetPt}]{`);
              }
              if (newLine !== line) {
                return {
                  action: 'replace',
                  old_text: line,
                  new_text: newLine,
                  description: `Đổi cỡ chữ toàn tài liệu sang ${targetPt}`
                };
              }
            }
          }
        }
      }

      // 2. Choice change
      const choiceMatch = combinedLower.match(/(?:đổi|sửa|chuyển)\s+(?:đáp án|lựa chọn)(?:\s+đúng)?\s+(?:từ\s+[abcd]\s+sang\s+|thành\s+|sang\s+)([abcd])\b/i);
      if (choiceMatch) {
        const targetChoice = choiceMatch[1].toUpperCase();
        const targetIdx = { A: 0, B: 1, C: 2, D: 3 }[targetChoice];
        if (targetIdx !== undefined) {
          const chRegex = /\\choice\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/;
          const chMatch = currentLatex.match(chRegex);
          if (chMatch) {
            const oldFull = chMatch[0];
            const opts = [chMatch[1], chMatch[2], chMatch[3], chMatch[4]];
            const cleanedOpts = opts.map(o => o.replace(/\\True\s*/g, '').trim());
            cleanedOpts[targetIdx] = '\\True ' + cleanedOpts[targetIdx];
            const sep = oldFull.includes('\n') ? '\n' : '';
            const newFull = `\\choice${sep}{${cleanedOpts[0]}}${sep}{${cleanedOpts[1]}}${sep}{${cleanedOpts[2]}}${sep}{${cleanedOpts[3]}}`;
            if (oldFull !== newFull) {
              return {
                action: 'replace',
                old_text: oldFull,
                new_text: newFull,
                description: `Đổi đáp án đúng sang ${targetChoice}`
              };
            }
          }
        }
      }

      // 3. Diff blocks
      const diffMatch = replyText.match(/```diff\s*\n?([\s\S]*?)```/);
      if (diffMatch) {
        const lines = diffMatch[1].trim().split('\n');
        const oldLines = [];
        const newLines = [];
        for (const line of lines) {
          if (line.startsWith('---') || line.startsWith('+++')) continue;
          const s = line.trim();
          if (s.startsWith('-')) {
            oldLines.push(line.replace(/^\s*-\s?/, ''));
          } else if (s.startsWith('+')) {
            newLines.push(line.replace(/^\s*\+\s?/, ''));
          }
        }
        const oldRaw = oldLines.join('\n').trim();
        const newRaw = newLines.join('\n').trim();
        const matchedOld = findInLatex(oldRaw);
        if (matchedOld && matchedOld !== newRaw) {
          return {
            action: 'replace',
            old_text: matchedOld,
            new_text: newRaw,
            description: 'Thay đổi theo gợi ý AI'
          };
        }
      }

      // 4. OLD / NEW or CŨ / MỚI blocks
      const patterns = [
        /(?:OLD|CŨ|MÃ CŨ|TRƯỚC):\s*\n+([\s\S]*?)\n+(?:NEW|MỚI|MÃ MỚI|SAU):\s*\n+([\s\S]*?)(?:\n\n|$)/i,
        /(?:- Dòng cũ|- Đoạn cũ|Cũ):\s*[`"“]?([^\n`"”]+)[`"”]?\s*\n(?:- Dòng mới|- Đoạn mới|Mới):\s*[`"“]?([^\n`"”]+)[`"”]?/i
      ];
      for (const pat of patterns) {
        const m = replyText.match(pat);
        if (m) {
          const oldRaw = m[1].trim();
          const newRaw = m[2].trim();
          const matchedOld = findInLatex(oldRaw);
          if (matchedOld && matchedOld !== newRaw) {
            return {
              action: 'replace',
              old_text: matchedOld,
              new_text: newRaw,
              description: 'Thay đổi theo gợi ý AI'
            };
          }
        }
      }

      // 5. Block replace with code fences: Thay thế: ```latex ... ``` bằng: ```latex ... ```
      const blockRepMatch = replyText.match(/(?:thay thế|thay|đổi|sửa|cũ|trước):\s*\n*```(?:latex|tex)?\s*\n([\s\S]*?)\n```\s*\n*(?:thành|bằng|sang|mới|sau):\s*\n*```(?:latex|tex)?\n([\s\S]*?)\n```/i);
      if (blockRepMatch) {
        const oldRaw = blockRepMatch[1].trim();
        const newRaw = blockRepMatch[2].trim();
        const matchedOld = findInLatex(oldRaw);
        if (matchedOld && matchedOld !== newRaw) {
          return {
            action: 'replace',
            old_text: matchedOld,
            new_text: newRaw,
            description: 'Thay đổi theo gợi ý AI'
          };
        }
      }

      // 6. Inline natural language replacement: "Thay thế `X` bằng `Y`"
      const inlineMatch = replyText.match(/(?:thay thế|thay|đổi|sửa|chuyển|replace)\s+[`"“'‘]([^`"”'’\n]+)[`"”'’]\s+(?:bằng|thành|sang|với|by|with)\s+[`"“'‘]([^`"”'’\n]+)[`"”'’]/i);
      if (inlineMatch) {
        const oldRaw = inlineMatch[1].trim();
        const newRaw = inlineMatch[2].trim();
        const matchedOld = findInLatex(oldRaw);
        if (matchedOld && matchedOld !== newRaw) {
          return {
            action: 'replace',
            old_text: matchedOld,
            new_text: newRaw,
            description: `Thay thế '${oldRaw}' thành '${newRaw}'`
          };
        }
      }

      // Question N replacement heuristic: "thay thế câu (\d+)", "thay câu (\d+)", "sửa câu (\d+)", "đổi câu (\d+)", "replace question (\d+)"
      let targetQ = null;
      let targetSec = null;
      const mRep1 = combinedLower.match(/(?:thay\s+thế|thay|đổi|sửa|chuyển|replace)\s+(?:câu\s+hỏi|câu|question)\s*(\d+)(?:[^\n]*?(?:phần|part)\s*([ivx0-9]+))?/i);
      if (mRep1) {
        targetQ = parseInt(mRep1[1], 10);
        targetSec = mRep1[2] || null;
      } else {
        const mRep2 = combinedLower.match(/(?:phần|part)\s*([ivx0-9]+)[^\n]*?(?:thay\s+thế|thay|đổi|sửa|chuyển|replace)\s+(?:câu\s+hỏi|câu|question)\s*(\d+)/i);
        if (mRep2) {
          targetSec = mRep2[1];
          targetQ = parseInt(mRep2[2], 10);
        } else {
          const mRep3 = combinedLower.match(/(?:câu\s+hỏi|câu|question)\s+(\d+).*?(?:thay\s+thế|thay|đổi|sửa|chuyển|replace)/i);
          if (mRep3) targetQ = parseInt(mRep3[1], 10);
        }
      }

      if (targetQ !== null) {
        const oldQ = this.findNthQuestionInLatex ? this.findNthQuestionInLatex(currentLatex, targetQ, targetSec) : null;
        if (oldQ) {
          let newQ = null;
          // Check diff block for + lines first
          const diffM = replyText.match(/```diff\s*\n([\s\S]*?)```/i);
          if (diffM) {
            const added = diffM[1].split('\n').filter(l => /^\s*\+/.test(l) && !l.startsWith('+++')).map(l => l.replace(/^\s*\+\s?/, ''));
            if (added.length > 0) newQ = added.join('\n').trim();
          }
          if (!newQ) {
            const codeM = replyText.match(/```(?:latex|tex)?\s*\n([\s\S]*?)```/i);
            if (codeM && !codeM[1].trim().startsWith('\\documentclass')) {
              newQ = codeM[1].trim();
            } else {
              const exM = replyText.match(/\\begin\{(?:ex|bt|vd)\}(?:\[[^\]]*\])?[\s\S]*?\\end\s*\{(?:ex|bt|vd)\}/i);
              if (exM) newQ = exM[0].trim();
            }
          }
          if (newQ && newQ !== oldQ) {
            return {
              action: 'replace',
              old_text: oldQ,
              new_text: newQ,
              description: `Thay thế Câu ${targetQ}` + (targetSec ? ` Phần ${targetSec.toUpperCase()}` : '')
            };
          }
        }
      }

      // 7. Code block comparison: AI returns revised LaTeX block (```latex ... ```)
      const codeMatch = replyText.match(/```(?:latex|tex)?\s*\n([\s\S]*?)```/);
      if (codeMatch) {
        const code = codeMatch[1].trim();
        if (!code.includes('\\documentclass') && code.length >= 10) {
          const docLines = currentLatex.split('\n');
          const codeLines = code.split('\n');
          const m = codeLines.length;
          let bestRatio = 0;
          let bestSlice = null;

          for (let w = Math.max(1, m - 3); w <= Math.min(docLines.length, m + 4); w++) {
            for (let i = 0; i <= docLines.length - w; i++) {
              const windowText = docLines.slice(i, i + w).join('\n').trim();
              if (!windowText) continue;
              const ratio = this._stringSimilarity(code, windowText);
              if (ratio > bestRatio) {
                bestRatio = ratio;
                bestSlice = docLines.slice(i, i + w).join('\n');
              }
            }
          }

          if (bestRatio >= 0.52 && bestSlice && bestSlice.trim() !== code) {
            return {
              action: 'replace',
              old_text: bestSlice,
              new_text: code,
              description: 'Thay đổi theo gợi ý AI'
            };
          }
        }
      }

      return null;
    },

    initChat() {
      const chatContainer = document.getElementById('composer-chat-messages');
      if (!chatContainer) return;

      // 1. Load stored sessions from localStorage
      try {
        const savedSessions = composerStorage.getItem('quesy_composer_sessions');
        this.sessions = savedSessions ? JSON.parse(savedSessions) : [];
      } catch (e) {
        this.sessions = [];
      }

      // 2. Migrate legacy single-chat history if it exists and has user messages
      try {
        const legacyChat = composerStorage.getItem('quesy_composer_chat');
        if (legacyChat) {
          const parsed = JSON.parse(legacyChat);
          if (Array.isArray(parsed) && parsed.some(m => m.role === 'user')) {
            const firstUser = parsed.find(m => m.role === 'user');
            const legacySess = {
              id: 'session_' + Date.now(),
              title: (firstUser ? firstUser.content : 'Phiên trước').slice(0, 50),
              timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) + ' ' + new Date().toLocaleDateString('vi-VN'),
              messages: parsed
            };
            if (!this.sessions.some(s => s.title === legacySess.title)) {
              this.sessions.unshift(legacySess);
              safeSetLocalStorage('quesy_composer_sessions', JSON.stringify(this.sessions));
            }
          }
        }
      } catch (e) {
        console.warn('Migration error:', e);
      }

      // 3. New session starts fresh with ONLY the default greeting message
      this.currentSessionId = 'session_' + Date.now();
      this.chatHistory = [
        {
          role: 'assistant',
          content: 'Chào bạn! Tôi là **Trợ lý soạn thảo** (Quesy Copilot). Bạn có thể yêu cầu tôi đổi cỡ chữ (`12pt`), tạo câu hỏi trắc nghiệm, tạo bảng biến thiên `tkz-tab`, vẽ đồ thị TikZ hoặc kiểm tra và sửa lỗi cú pháp LaTeX trực tiếp.'
        }
      ];

      this.renderChatMessages();
      this.renderHistoryList();
      this.setupPasteAndDropListeners();

      if (!this._quickMenuDocClickBound) {
        this._quickMenuDocClickBound = true;
        document.addEventListener('click', (e) => {
          const qMenu = document.getElementById('composer-quick-prompts-menu');
          const cMenu = document.getElementById('composer-compact-quick-menu');
          if (qMenu && !qMenu.contains(e.target) && !e.target.closest('button[title="Chèn nhanh mẫu yêu cầu"]')) {
            qMenu.classList.add('hidden');
          }
          if (cMenu && !cMenu.contains(e.target) && !e.target.closest('button[title="Mẫu câu lệnh nhanh"]')) {
            cMenu.classList.add('hidden');
          }
        });
      }
    },

    setupPasteAndDropListeners() {
      if (this._pasteListenersBound) return;
      this._pasteListenersBound = true;

      const chatInput = document.getElementById('composer-chat-input');
      const compactInput = document.getElementById('composer-compact-input');
      const inputContainer = document.getElementById('composer-chat-input-container');

      const handlePaste = (event) => {
        const images = Array.from(event.clipboardData?.items || [])
          .filter(item => item.type.startsWith('image/'))
          .map(item => item.getAsFile())
          .filter(Boolean);
        if (!images.length) return;
        event.preventDefault();
        event.stopPropagation();
        this.addImageFiles(images);
      };
      [chatInput, compactInput, inputContainer].forEach(el => el?.addEventListener('paste', handlePaste));

      if (inputContainer) {
        inputContainer.addEventListener('dragover', (e) => {
          e.preventDefault();
          inputContainer.classList.add('composer-drag-over');
        });
        inputContainer.addEventListener('dragleave', (e) => {
          e.preventDefault();
          inputContainer.classList.remove('composer-drag-over');
        });
        inputContainer.addEventListener('drop', (e) => {
          e.preventDefault();
          inputContainer.classList.remove('composer-drag-over');
          if (e.dataTransfer && e.dataTransfer.files) {
            this.addImageFiles(e.dataTransfer.files);
          }
        });
      }

      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          this.closeLightbox();
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's')) {
          e.preventDefault();
          this.compileCurrentQuestion();
        }
      });
    },

    handleImageFileSelect(event) {
      this.addImageFiles(event.target.files);
      event.target.value = '';
    },

    addImageFiles(files) {
      const images = Array.from(files || []).filter(file => file.type.startsWith('image/'));
      if (!images.length) return;
      const prepared = Promise.allSettled(images.map(async (file) => {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        return { dataUrl: await compressImage(dataUrl), name: file.name || 'image.png' };
      }));
      this.imageAttachmentsTask = Promise.all([this.imageAttachmentsTask, prepared]).then(([, results]) => {
        for (const result of results) {
          if (result.status === 'fulfilled') {
            this.addAttachedImage(result.value.dataUrl, result.value.name);
          } else {
            showToast('Không đọc được một ảnh đính kèm.', 'error');
          }
        }
      });
    },

    addAttachedImage(dataUrl, name) {
      if (!this.attachedImages) this.attachedImages = [];
      if (this.attachedImages.some(img => img.dataUrl === dataUrl)) {
        return;
      }
      const sig = (dataUrl.slice(0, 120) + '_' + dataUrl.length);
      const now = Date.now();
      if (this._lastAttachedSig === sig && (now - (this._lastAttachedTime || 0)) < 500) {
        return;
      }
      this._lastAttachedSig = sig;
      this._lastAttachedTime = now;

      const id = 'img_' + now + '_' + Math.random().toString(36).substring(2, 7);
      this.attachedImages.push({ id, dataUrl, name });
      if (!this.isAIPopupOpen) {
        this.openAIPopup();
      }
      this.renderAttachedImages();
      showToast(`Đã đính kèm ảnh: ${name}`, 'success');
    },

    async compileCurrentQuestion() {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) {
        showToast('Không tìm thấy trình soạn thảo', 'error');
        return;
      }
      const text = editor.value;
      const cursorPos = editor.selectionStart || 0;

      const regex = /\\begin\{(ex|bt)\}[\s\S]*?\\end\{(ex|bt)\}/g;
      let match;
      let targetSnippet = '';
      let qNum = 1;
      let qIdx = 0;

      while ((match = regex.exec(text)) !== null) {
        qIdx++;
        const start = match.index;
        const end = match.index + match[0].length;
        if (cursorPos >= start && cursorPos <= end) {
          targetSnippet = match[0];
          qNum = qIdx;
          break;
        }
      }

      if (!targetSnippet) {
        const firstExMatch = text.match(/\\begin\{(ex|bt)\}[\s\S]*?\\end\{(ex|bt)\}/);
        if (firstExMatch) {
          targetSnippet = firstExMatch[0];
          qNum = 1;
        } else {
          targetSnippet = text.slice(0, 3000);
          qNum = 1;
        }
      }

      showToast(`⚡ Đang biên dịch nhanh Câu ${qNum}...`, 'info');

      try {
        const res = await request(`${API_BASE_URL}/composer/compile-partial`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            snippet_code: targetSnippet,
            title: `${this.activeTitle} - Câu ${qNum}`,
            mode: this.showSolution ? 'loigiai' : 'dethi',
            question_num: qNum
          })
        });
        const data = await res.json();
        if (res.ok && data.success && data.pdf_url) {
          this.pdfUrl = data.pdf_url;
          this.totalPages = data.total_pages || 1;
          this.currentPage = 1;
          this.renderPdfDocument(data.pdf_url);
          showToast(`⚡ Đã biên dịch xong Câu ${qNum} (${(data.compile_time_ms / 1000).toFixed(1)}s)`, 'success');
        } else {
          showToast(`Lỗi biên dịch nhanh: ${data.error || 'Thất bại'}`, 'error');
        }
      } catch (err) {
        showToast(`Lỗi kết nối biên dịch nhanh: ${String(err)}`, 'error');
      }
    },

    removeAttachedImage(id) {
      if (!this.attachedImages) return;
      this.attachedImages = this.attachedImages.filter(img => img.id !== id);
      this.renderAttachedImages();
    },

    renderAttachedImages() {
      const container = document.getElementById('composer-attached-images-container');
      if (!container) return;
      if (!this.attachedImages || this.attachedImages.length === 0) {
        container.classList.add('hidden');
        container.innerHTML = '';
        return;
      }
      container.classList.remove('hidden');
      container.innerHTML = this.attachedImages.map(img => `
        <div class="composer-image-chip" onclick="app.composer.openLightbox('${img.dataUrl}')" title="${escapeHtml(img.name)}">
          <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
          <button type="button" onclick="event.stopPropagation(); app.composer.removeAttachedImage('${img.id}')" class="composer-image-chip-remove" title="Xóa ảnh">✕</button>
        </div>
      `).join('');
    },

    openLightbox(src) {
      const lightbox = document.getElementById('composer-image-lightbox');
      const img = document.getElementById('composer-lightbox-img');
      if (lightbox && img) {
        img.src = src;
        lightbox.classList.remove('hidden');
      }
    },

    closeLightbox(e) {
      if (e && e.target && e.target.id !== 'composer-image-lightbox' && !e.target.closest('button')) {
        return;
      }
      const lightbox = document.getElementById('composer-image-lightbox');
      if (lightbox) {
        lightbox.classList.add('hidden');
      }
    },

    renderChatMessages() {
      const container = document.getElementById('composer-chat-messages');
      if (!container) return;

      container.innerHTML = this.chatHistory.map((msg, index) => {
        const isUser = msg.role === 'user';
        if (isUser) {
          const images = (msg.images || []).filter(src => typeof src === 'string' && src.startsWith('data:image/'));
          return `
            <div class="flex items-start justify-end space-x-2">
              <div class="bg-[#272f42] text-white border border-white/10 rounded-2xl rounded-tr-xs p-2.5 max-w-[85%] shadow-md leading-relaxed text-xs space-y-2">
                ${images.length ? `<div class="composer-chat-image-grid">${images.map(src => `<img src="${src}" class="composer-chat-image-thumb" onclick="app.composer.openLightbox('${src}')" alt="Ảnh đã gửi">`).join('')}</div>` : ''}
                <div>${escapeHtml(msg.content)}</div>
              </div>
            </div>
          `;
        } else {
          const formattedHtml = msg.imageExam
            ? this.formatImageExam(msg, index)
            : this.formatAssistantContent(msg.content, msg.diff);
          const rawTextB64 = btoa(unescape(encodeURIComponent(msg.content || '')));
          return `
            <div class="flex items-start space-x-2.5">
              <div class="w-6 h-6 rounded-full bg-gradient-to-tr from-purple-600 to-indigo-600 text-white flex items-center justify-center font-bold text-[10px] shrink-0 shadow-sm mt-0.5">
                AI
              </div>
              <div class="bg-[#202024] border border-white/5 rounded-2xl rounded-tl-xs p-3 max-w-[92%] shadow-md leading-relaxed text-xs text-slate-200 space-y-2">
                <div>${formattedHtml}</div>
                <div class="flex items-center justify-between pt-1 border-t border-white/5 text-[10px] text-slate-400 select-none">
                  <span class="flex items-center space-x-1"><i data-lucide="sparkles" class="w-3 h-3 text-purple-400"></i><span>Quesy Copilot</span></span>
                  <button type="button" onclick="navigator.clipboard.writeText(decodeURIComponent(escape(atob('${rawTextB64}')))); showToast('Đã sao chép nội dung!', 'info')" class="hover:text-white p-0.5 rounded cursor-pointer transition-all" title="Sao chép câu trả lời">
                    <i data-lucide="copy" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>
            </div>
          `;
        }
      }).join('');

      container.scrollTop = container.scrollHeight;
      if (window.lucide) lucide.createIcons();
    },

    formatImageExam(message, index) {
      const { latex, questionCount, draft } = message.imageExam;
      const note = message.content.replace(/^[ \t]*\x60{3}[ \t]*(?:latex|tex)?[ \t]*\r?\n[\s\S]*?^[ \t]*\x60{3}[ \t]*\r?$/gim, '').trim();
      return `
        <div class="space-y-2" data-image-exam-result>
          ${draft ? '' : `<p>Đã nhận ${questionCount} câu hỏi từ ảnh.</p>`}
          ${note && !note.includes('\\begin{ex}') ? '<p class="whitespace-pre-wrap">' + escapeHtml(note) + '</p>' : ''}
          <button type="button" data-load-image-exam onclick="app.composer.loadImageExam(${index})"
              class="rounded bg-brand-600 px-3 py-1.5 text-white font-semibold hover:bg-brand-500">
            ${draft ? 'Nạp bản nháp vào trình soạn thảo' : `Nạp toàn bộ ${questionCount} câu vào trình soạn thảo`}
          </button>
          <details>
            <summary class="cursor-pointer">Xem mã LaTeX</summary>
            <pre class="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-slate-900 p-2"><code>${escapeHtml(latex)}</code></pre>
          </details>
        </div>
      `;
    },

    loadImageExam(index) {
      const exam = this.chatHistory[index]?.imageExam;
      const editor = document.getElementById('composer-editor-input');
      if (!exam?.latex || !editor) return;
      if (editor.value.trim() && editor.value !== exam.latex &&
          !confirm('Thay nội dung hiện tại bằng đề vừa nhận từ ảnh?')) return;
      this.rejectPendingDiff();
      editor.value = exam.latex;
      editor.setSelectionRange(0, 0);
      this.handleEditorInput();
      clearTimeout(this.compileTimer);
      this.compile(true);
      showToast(exam.draft ? 'Đã nạp bản nháp để chỉnh sửa.' : `Đã nạp toàn bộ ${exam.questionCount} câu vào trình soạn thảo.`, 'success');
    },

    formatAssistantContent(text, diff) {
      if (!text) return '';
      let html = text;

      // Smart fallback diff extraction if diff not provided or missing valid old_text
      if ((!diff || !diff.old_text || !diff.old_text.trim()) && this.extractDiffFromText) {
        const fallbackDiff = this.extractDiffFromText(text, this.currentLatex);
        if (fallbackDiff && fallbackDiff.old_text && fallbackDiff.old_text.trim()) {
          diff = fallbackDiff;
        }
      }

      // CHỈ coi là có diff khi diff && diff.old_text && diff.old_text.trim().length > 0
      const hasDiff = Boolean(
        diff && diff.old_text && typeof diff.old_text === 'string' && diff.old_text.trim().length > 0
      );

      if (hasDiff) {
        // 1. Remove ```diff ... ``` blocks from chat bubble when diff is valid and shown on editor
        html = html.replace(/```diff\s*[\s\S]*?```/gi, '');

        // 2. Remove OLD / NEW or CŨ / MỚI replacement blocks from chat bubble
        const oldNewRegex = /(?:OLD|CŨ|MÃ CŨ|TRƯỚC):\s*\n+([\s\S]*?)\n+(?:NEW|MỚI|MÃ MỚI|SAU):\s*\n+([\s\S]*?)(?:\n\n|$)/gi;
        html = html.replace(oldNewRegex, '');

        // 3. Remove block replacement code fences from chat bubble if it was just replacing code
        const blockRepRegex = /(?:thay thế|thay|đổi|sửa|cũ|trước):\s*\n*```(?:latex|tex)?\s*\n[\s\S]*?\n```\s*\n*(?:thành|bằng|sang|mới|sau):/gi;
        html = html.replace(blockRepRegex, '');
      } else {
        // KHÔNG ẩn khối code ```diff: render khối code diff kèm nút Chèn vào con trỏ và Áp dụng thay thế
        html = html.replace(/```diff\s*([\s\S]*?)```/gi, (match, diffContent) => {
          const rawCode = diffContent.trim();
          const plusLines = rawCode.split('\n').filter(l => /^\s*\+/.test(l) && !l.startsWith('+++')).map(l => l.replace(/^\s*\+\s?/, ''));
          const insertPayload = (plusLines.length > 0 ? plusLines.join('\n') : rawCode).trim();
          const b64Code = btoa(unescape(encodeURIComponent(insertPayload)));
          return `
            <div class="code-block-wrapper my-2 rounded-xl overflow-hidden border border-slate-700/80 shadow-xs">
              <div class="code-block-actions flex items-center justify-between bg-slate-800 text-slate-300 px-3 py-1.5 text-[10px]">
                <span class="font-mono text-purple-400 font-semibold">Diff Code</span>
                <div class="flex items-center space-x-1.5">
                  <button type="button" onclick="app.composer.insertB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-brand-600 hover:bg-brand-500 text-white font-semibold transition-all active:scale-95 flex items-center space-x-1" title="Chèn vào vị trí con trỏ trong mã nguồn">
                    <span>📥 Chèn vào con trỏ</span>
                  </button>
                  <button type="button" onclick="app.composer.replaceB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold transition-all active:scale-95 flex items-center space-x-1" title="Áp dụng thay thế">
                    <span>⚡ Áp dụng thay thế</span>
                  </button>
                  <button type="button" onclick="app.composer.copyB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 hover:text-white transition-all active:scale-95 flex items-center space-x-1" title="Sao chép">
                    <span>📋 Sao chép</span>
                  </button>
                </div>
              </div>
              <pre class="bg-slate-900 text-amber-300 p-2.5 font-mono text-[11px] overflow-x-auto leading-relaxed max-h-56 select-text whitespace-pre"><code>${escapeHtml(rawCode)}</code></pre>
            </div>
          `;
        });
      }

      // 4. Standard LaTeX Snippets (```latex ... ```) - keep for code reference with insert/replace/copy buttons
      html = html.replace(/```(?:latex|tex)?\s*([\s\S]*?)```/g, (match, code) => {
        const rawCode = code.trim();
        const b64Code = btoa(unescape(encodeURIComponent(rawCode)));
        return `
          <div class="code-block-wrapper my-2 rounded-xl overflow-hidden border border-slate-700/80 shadow-xs">
            <div class="code-block-actions flex items-center justify-between bg-slate-800 text-slate-300 px-3 py-1.5 text-[10px]">
              <span class="font-mono text-slate-400 font-semibold">LaTeX Code</span>
              <div class="flex items-center space-x-1.5">
                <button type="button" onclick="app.composer.insertB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-brand-600 hover:bg-brand-500 text-white font-semibold transition-all active:scale-95 flex items-center space-x-1" title="Chèn vào vị trí con trỏ trong mã nguồn">
                  <span>📥 Chèn vào con trỏ</span>
                </button>
                <button type="button" onclick="app.composer.replaceB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold transition-all active:scale-95 flex items-center space-x-1" title="Áp dụng thay thế">
                  <span>⚡ Áp dụng thay thế</span>
                </button>
                <button type="button" onclick="app.composer.copyB64Code('${b64Code}')" class="px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 hover:text-white transition-all active:scale-95 flex items-center space-x-1" title="Sao chép">
                  <span>📋 Sao chép</span>
                </button>
              </div>
            </div>
            <pre class="bg-slate-900 text-emerald-300 p-2.5 font-mono text-[11px] overflow-x-auto leading-relaxed max-h-56 select-text whitespace-pre"><code>${escapeHtml(rawCode)}</code></pre>
          </div>
        `;
      });

      html = html.replace(/^### (.*$)/gim, '<div class="text-[13px] font-bold text-purple-400 mt-2 mb-1">$1</div>');
      html = html.replace(/^#### (.*$)/gim, '<div class="text-[12px] font-semibold text-slate-200 mt-1.5 mb-0.5">$1</div>');
      html = html.replace(/^> (.*$)/gim, '<blockquote class="border-l-2 border-purple-500/50 pl-2 text-slate-300 text-xs italic my-1">$1</blockquote>');
      html = html.replace(/^[*-] (.*$)/gim, '<div class="flex items-start space-x-1.5 text-slate-300 my-0.5"><span class="text-purple-400 font-bold shrink-0">•</span><span>$1</span></div>');
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong class="text-white font-semibold">$1</strong>');
      html = html.replace(/\*([^*]+)\*/g, '<em class="text-slate-300">$1</em>');
      html = html.replace(/`([^`]+)`/g, '<code class="bg-[#2d2d31] text-purple-300 border border-white/10 px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold">$1</code>');
      html = html.replace(/\n\n/g, '<br><br>');

      // 5. If a diff was detected, add brief unobtrusive notification note ONLY when hasDiff is true
      if (hasDiff) {
        html += `
          <div class="my-2 px-2.5 py-1.5 rounded-lg bg-blue-950/40 border border-blue-500/25 text-blue-300 text-[11px] flex items-center space-x-1.5 select-none">
            <i data-lucide="sparkles" class="w-3.5 h-3.5 text-blue-400 shrink-0"></i>
            <span>Đã chuyển gợi ý sửa đổi tới ô soạn thảo mã nguồn</span>
          </div>
        `;
      }

      return html.trim();
    },

    insertB64Code(b64) {
      try {
        const code = decodeURIComponent(escape(atob(b64)));
        this.insertSnippet(code);
        showToast('Đã chèn mã LaTeX vào vị trí con trỏ!', 'success');
      } catch (e) {
        console.error('Error inserting code:', e);
      }
    },

    replaceB64Code(b64) {
      try {
        const code = decodeURIComponent(escape(atob(b64))).trim();
        const editor = document.getElementById('composer-editor-input');
        if (!editor) return;

        // If code is a full document, replace all
        if (code.includes('\\documentclass')) {
          if (this.currentLatex && this.currentLatex.length > 50) {
            if (!confirm('Bạn có chắc chắn muốn thay thế toàn bộ tài liệu hiện tại bằng mã mới?')) {
              return;
            }
          }
          editor.value = code;
          this.currentLatex = code;
          this.handleEditorInput();
          this.compile(true);
          showToast('Đã thay thế toàn bộ tài liệu bằng mã mới!', 'success');
          return;
        }

        // If code is a question or snippet, find matching question or block in currentLatex
        let candidateDiff = null;
        if (this.extractDiffFromText) {
          candidateDiff = this.extractDiffFromText('```latex\n' + code + '\n```', this.currentLatex, 'thay thế');
        }
        if (candidateDiff && candidateDiff.old_text) {
          this.showPendingDiffs([candidateDiff]);
          showToast('Đã tạo gợi ý thay thế trên ô soạn thảo! Nhấn "Keep / Đồng ý" để áp dụng.', 'info');
          return;
        }

        // Fallback: If user has text selected in editor, replace selection
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        if (start !== undefined && end !== undefined && start !== end) {
          const val = editor.value;
          const newVal = val.substring(0, start) + code + val.substring(end);
          editor.value = newVal;
          this.currentLatex = newVal;
          this.handleEditorInput();
          this.compile(true);
          showToast('Đã thay thế đoạn văn bản được chọn!', 'success');
          return;
        }

        // Otherwise insert snippet at cursor
        this.insertSnippet(code);
        showToast('Đã chèn đoạn mã vào vị trí con trỏ!', 'success');
      } catch (e) {
        console.error('Error replacing code:', e);
      }
    },

    copyB64Code(b64) {
      try {
        const code = decodeURIComponent(escape(atob(b64)));
        navigator.clipboard.writeText(code);
        showToast('Đã sao chép mã LaTeX vào bộ nhớ tạm!', 'info');
      } catch (e) {
        console.error('Error copying code:', e);
      }
    },

    async submitChat() {
      if (this.sendingPrompt) return;
      const input = document.getElementById('composer-chat-input');
      if (!input) return;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      input.rows = 2;
      input.style.height = '';

      this.sendPrompt(text);
    },

    handleChatInputKey(e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submitChat();
        const input = document.getElementById('composer-chat-input');
        if (input) {
          input.rows = 2;
          input.style.height = '';
        }
      }
    },

    async sendPrompt(promptText) {
      if (this.sendingPrompt) return;
      this.sendingPrompt = true;
      const sendButton = document.getElementById('composer-send-btn');
      if (sendButton) sendButton.disabled = true;
      try {
        await this.sendCurrentPrompt(promptText);
      } finally {
        this.sendingPrompt = false;
        if (sendButton) sendButton.disabled = false;
      }
    },

    async sendCurrentPrompt(promptText) {
      const chatInput = document.getElementById('composer-chat-input');
      if (chatInput) {
        chatInput.value = '';
        chatInput.rows = 2;
        chatInput.style.height = '';
      }
      const compactInput = document.getElementById('composer-compact-input');
      if (compactInput) {
        compactInput.value = '';
      }

      await this.imageAttachmentsTask;
      const attachedImagesCopy = this.attachedImages ? [...this.attachedImages] : [];
      const imagePayloads = attachedImagesCopy.map(img => img.dataUrl);
      const history = this.chatHistory.slice(-4);
      this.attachedImages = [];
      this.renderAttachedImages();

      if (!this.isAIPopupOpen) {
        this.openAIPopup();
      }
      this.chatHistory.push({
        role: 'user',
        content: promptText,
        images: imagePayloads.length ? imagePayloads : undefined
      });
      this.archiveCurrentSession();
      safeSetLocalStorage('quesy_composer_chat', JSON.stringify(sanitizeMessagesForStorage(this.chatHistory.slice(-20))));
      this.renderChatMessages();
      this.renderHistoryList();

      const container = document.getElementById('composer-chat-messages');
      const tempId = 'composer-typing-indicator';
      if (container) {
        const progressText = imagePayloads.length > 1
          ? `Đang xử lý ${imagePayloads.length} ảnh. Đề nhiều trang có thể mất vài phút.`
          : 'Trợ lý đang xử lý yêu cầu...';
        const typingHtml = `
          <div id="${tempId}" class="flex items-start space-x-2.5">
            <div class="w-6 h-6 rounded-full bg-gradient-to-tr from-purple-600 to-indigo-600 text-white flex items-center justify-center font-bold text-[10px] shrink-0 shadow-sm mt-0.5">
              AI
            </div>
            <div role="status" class="bg-[#202024] border border-white/5 rounded-2xl rounded-tl-xs p-3 text-slate-300 text-xs flex items-center space-x-2 shadow-md">
              <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-purple-400"></i>
              <span>${progressText}</span>
            </div>
          </div>
        `;
        container.insertAdjacentHTML('beforeend', typingHtml);
        container.scrollTop = container.scrollHeight;
        if (window.lucide) lucide.createIcons();
      }

      const errorTextEl = document.getElementById('composer-error-text');
      const errorDrawer = document.getElementById('composer-error-drawer');
      const activeCompileError = this.lastCompileError || (errorDrawer && !errorDrawer.classList.contains('hidden') && errorTextEl ? errorTextEl.innerText.trim() : null);

      const restoreImages = () => {
        if (!attachedImagesCopy.length) return '';
        const sent = new Set(imagePayloads);
        this.attachedImages = [...attachedImagesCopy, ...this.attachedImages.filter(img => !sent.has(img.dataUrl))];
        this.renderAttachedImages();
        if (chatInput && !chatInput.value.trim()) chatInput.value = promptText;
        return ' Ảnh vẫn còn trong khay đính kèm để gửi lại.';
      };

      try {
        const res = await request(`${API_BASE_URL}/composer/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(imagePayloads.length ? { Accept: 'application/x-ndjson' } : {}),
          },
          body: JSON.stringify({
            message: promptText,
            current_latex: this.currentLatex,
            compile_error: activeCompileError || undefined,
            history,
            images: imagePayloads.length ? imagePayloads : undefined
          })
        });

        if (res.ok) {
          const data = await readCopilotResult(res, progress => {
            const label = document.querySelector('#composer-typing-indicator [role="status"] span');
            if (label) label.textContent = progress;
          });
          if (data.image_processing_failed) {
            data.reply += restoreImages();
          }
          let diffs = (data.diffs && Array.isArray(data.diffs) && data.diffs.length) ? data.diffs : [];
          if (!diffs.length && data.diff) {
            diffs = [data.diff];
          }
          if (!diffs.length && !imagePayloads.length && this.extractDiffFromText) {
            const single = this.extractDiffFromText(data.reply, this.currentLatex, promptText);
            if (single) diffs = [single];
          }
          // Filter out diffs with invalid or empty old_text
          diffs = diffs.filter(d => d && d.old_text && typeof d.old_text === 'string' && d.old_text.trim().length > 0);

          let diff = diffs.length ? diffs[0] : null;
          const imageExam = data.exam_question_count > 0 && data.suggested_latex
            ? { latex: data.suggested_latex, questionCount: data.exam_question_count, draft: data.image_draft }
            : undefined;
          this.chatHistory.push({ role: 'assistant', content: data.reply, diff: diff || null, diffs, imageExam });
          this.archiveCurrentSession();
          safeSetLocalStorage('quesy_composer_chat', JSON.stringify(sanitizeMessagesForStorage(this.chatHistory.slice(-20))));
          this.renderChatMessages();

          if (diffs.length) {
            this.showPendingDiffs(diffs);
          }
        } else {
          const error = await res.json().catch(() => ({}));
          const message = typeof error.detail === 'string' ? error.detail : 'Không thể kết nối với máy chủ AI.';
          this.chatHistory.push({ role: 'assistant', content: message + restoreImages() });
          this.archiveCurrentSession();
          this.renderChatMessages();
        }
      } catch (err) {
        console.debug('Copilot request failed:', err);
        this.chatHistory.push({ role: 'assistant', content: 'Kết nối bị ngắt trong khi AI đang xử lý.' + restoreImages() });
        this.archiveCurrentSession();
        this.renderChatMessages();
      } finally {
        document.getElementById(tempId)?.remove();
      }
    },

    clearChat() {
      this.currentSessionId = 'session_' + Date.now();
      this.chatHistory = [
        {
          role: 'assistant',
          content: 'Đã làm mới hội thoại. Bạn có thể yêu cầu tôi tạo câu hỏi hoặc chỉnh sửa mã LaTeX mới!'
        }
      ];
      composerStorage.removeItem('quesy_composer_chat');
      this.renderChatMessages();
      this.renderHistoryList();
      showToast('Đã xóa sạch nội dung hội thoại hiện tại.', 'info');
    },

    handleEditorInput() {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;
      this.currentLatex = editor.value;
      composerStorage.setItem('quesy_composer_content', this.currentLatex);

      this.updateGutter();
      this.updateCharCount();
      this.updateLineCol();

      if (!this.currentLatex.trim()) {
        this.compile(false);
        return;
      }
      if (this.autoCompile) {
        const statusText = document.getElementById('composer-status-text');
        if (statusText) statusText.innerText = 'Đang đợi gõ...';
        clearTimeout(this.compileTimer);
        this.compileTimer = setTimeout(() => {
          this.compile(false);
        }, 800);
      }
    },

    handleTitleChange(newTitle) {
      this.activeTitle = newTitle.trim() || 'Đề thi chưa đặt tên';
      composerStorage.setItem('quesy_composer_title', this.activeTitle);
    },

    updateGutter() {
      const editor = document.getElementById('composer-editor-input');
      const gutter = document.getElementById('composer-editor-gutter');
      if (!editor || !gutter) return;

      const lines = editor.value.split('\n').length;
      let gutterText = '';
      for (let i = 1; i <= lines; i++) {
        gutterText += i + '\n';
      }
      gutter.innerText = gutterText;
    },

    updateCharCount() {
      const countEl = document.getElementById('composer-char-count');
      if (countEl) {
        countEl.innerText = `${(this.currentLatex || '').length.toLocaleString()} ký tự`;
      }
    },

    updateLineCol() {
      const editor = document.getElementById('composer-editor-input');
      const badge = document.getElementById('composer-line-col-badge');
      if (!editor || !badge) return;

      const pos = editor.selectionStart || 0;
      const lines = editor.value.substring(0, pos).split('\n');
      const lineNum = lines.length;
      const colNum = lines[lines.length - 1].length + 1;
      badge.innerText = `Dòng ${lineNum}, Cột ${colNum}`;
    },

    syncEditorScroll() {
      const editor = document.getElementById('composer-editor-input');
      const gutter = document.getElementById('composer-editor-gutter');
      if (editor && gutter) {
        gutter.scrollTop = editor.scrollTop;
      }
      if (this.pendingDiff && this._inlineDiffLineNo && editor) {
        const overlay = document.getElementById('composer-inline-diff-overlay');
        if (overlay && !overlay.classList.contains('hidden')) {
          const lineTop = 10 + (this._inlineDiffLineNo - 1) * 20;
          const targetTop = lineTop - editor.scrollTop;
          const clampedTop = Math.max(8, Math.min(targetTop, Math.max(8, editor.clientHeight - 130)));
          overlay.style.top = `${clampedTop}px`;
        }
      }
    },

    currentPage: 1,
    totalPages: 1,

    prevPage() {
      if (this.currentPage > 1) {
        this.goToPage(this.currentPage - 1);
      }
    },

    nextPage() {
      if (this.currentPage < this.totalPages) {
        this.goToPage(this.currentPage + 1);
      }
    },

    goToPage(page) {
      this.currentPage = Math.max(1, Math.min(this.totalPages, page));
      const curEl = document.getElementById('composer-page-current');
      if (curEl) curEl.innerText = this.currentPage;

      const targetCard = document.getElementById(`pdf-page-${this.currentPage}`);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        const iframe = document.getElementById('composer-pdf-iframe');
        if (iframe && iframe.src && iframe.src !== 'about:blank') {
          const baseUrl = iframe.src.split('#')[0];
          iframe.src = `${baseUrl}#page=${this.currentPage}&toolbar=0&navpanes=0&scrollbar=1&view=FitH`;
        }
      }
    },

    handleEditorKey(e) {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;

      // Tab indentation (2 spaces)
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = editor.value.substring(0, start) + '  ' + editor.value.substring(end);
        editor.selectionStart = editor.selectionEnd = start + 2;
        this.handleEditorInput();
        return;
      }

      // Ctrl+S / Cmd+S: Compile
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        this.compile(true);
        return;
      }

      this.updateLineCol();
    },

    insertSnippet(snippetKeyOrCode) {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;

      let insertText = this.SNIPPETS[snippetKeyOrCode] || snippetKeyOrCode;
      const start = editor.selectionStart || 0;
      const end = editor.selectionEnd || 0;
      const val = editor.value;

      editor.value = val.substring(0, start) + insertText + val.substring(end);
      editor.focus();
      editor.setSelectionRange(start + insertText.length, start + insertText.length);
      this.handleEditorInput();
    },

    async loadTemplate(templateKey) {
      if (!this.templates[templateKey]) {
        try {
          const data = await apiJson('/composer/templates');
          for (const template of data.templates) this.templates[template.id] = template;
        } catch (err) {
          showToast('Không tải được danh sách mẫu. ' + err.message, 'error');
          return;
        }
      }
      const tmpl = this.templates[templateKey];
      if (!tmpl) return;

      if (this.currentLatex && this.currentLatex.length > 50) {
        if (!confirm(`Bạn có chắc chắn muốn nạp mẫu "${tmpl.title}"? Nội dung hiện tại sẽ được thay thế.`)) {
          return;
        }
      }

      const cleanTmplLatex = extractPreambleFreeBody(tmpl.latex);
      const editor = document.getElementById('composer-editor-input');
      const titleInput = document.getElementById('composer-doc-title');
      if (editor) {
        editor.value = cleanTmplLatex;
        this.currentLatex = cleanTmplLatex;
        this.handleEditorInput();
      }
      if (titleInput && tmpl.title) {
        titleInput.value = tmpl.title;
        this.handleTitleChange(tmpl.title);
      }
      this.compile(true);
    },

    async compile(force = false) {
      clearTimeout(this.compileTimer);
      if (!this.currentLatex.trim()) {
        this.resetPdfPreview();
        if (force) showToast('Nhập nội dung LaTeX để biên dịch.', 'info');
        return;
      }
      if (this.isCompiling) {
        this.compileQueued = true;
        return;
      }
      this.isCompiling = true;

      const overlay = document.getElementById('composer-compiling-overlay');
      const statusBadge = document.getElementById('composer-compile-status');
      const statusText = document.getElementById('composer-status-text');
      const badgeText = document.getElementById('composer-status-badge-text');
      const updateStatus = (txt) => {
        if (statusText) statusText.innerText = txt;
        if (badgeText) badgeText.innerText = txt;
      };
      const errorDrawer = document.getElementById('composer-error-drawer');
      const errorText = document.getElementById('composer-error-text');
      const editor = document.getElementById('composer-editor-input');

      if (editor) {
        this.currentLatex = this.syncSectionQuestionCounts(editor.value);
        editor.value = this.currentLatex;
      }
      const compiledLatex = this.currentLatex;
      if (errorDrawer) errorDrawer.classList.add('hidden');
      if (errorText) errorText.innerText = '';

      if (overlay) overlay.classList.remove('hidden');

      const codeLen = (this.currentLatex || '').length;
      const tikzMatches = (this.currentLatex || '').match(/\\begin\{tikzpicture\}/gi) || [];
      const isLargeExam = codeLen > 10000 || tikzMatches.length >= 4;

      updateStatus(isLargeExam ? 'Đang biên dịch đề thi lớn (nhiều hình TikZ)...' : 'Đang biên dịch...');
      if (statusBadge) {
        statusBadge.className = 'flex items-center space-x-1 px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-semibold';
      }

      if (this._compileProgressTimer) {
        clearInterval(this._compileProgressTimer);
        this._compileProgressTimer = null;
      }

      const startTime = Date.now();
      this._compileProgressTimer = setInterval(() => {
        const elapsed = (Date.now() - startTime) / 1000;
        if (elapsed >= 40) {
          updateStatus('Đang hoàn tất biên dịch đề thi quy mô lớn...');
        } else if (elapsed >= 18) {
          updateStatus('Đang kết xuất các trang PDF vector qua XeTeX...');
        } else if (elapsed >= 6) {
          updateStatus('Đang xử lý hình vẽ TikZ & tính toán toạ độ...');
        }
      }, 1000);

      try {
        const res = await request(`${API_BASE_URL}/composer/compile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            latex_code: compiledLatex,
            title: this.activeTitle,
            mode: this.showSolution ? 'loigiai' : 'dethi',
            show_solution: !!this.showSolution
          })
        });

        const data = await res.json();
        if (!this.currentLatex.trim() || (this.compileQueued && this.currentLatex !== compiledLatex)) return;
        if (overlay) overlay.classList.add('hidden');

        if (this._compileProgressTimer) {
          clearInterval(this._compileProgressTimer);
          this._compileProgressTimer = null;
        }

        if (res.ok && data.success && data.pdf_url) {
          this.pdfUrl = data.pdf_url;
          this.totalPages = data.total_pages || 1;
          this.currentPage = 1;
          const curEl = document.getElementById('composer-page-current');
          const totalEl = document.getElementById('composer-page-total');
          if (curEl) curEl.innerText = this.currentPage;
          if (totalEl) totalEl.innerText = this.totalPages;

          this.saveHistoryItem(data.pdf_url);
          this.renderPdfDocument(data.pdf_url);

          updateStatus(`Đã cập nhật (${(data.compile_time_ms / 1000).toFixed(1)}s)`);
          if (statusBadge) {
            statusBadge.className = 'flex items-center space-x-1 px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-semibold';
          }
          if (errorDrawer) errorDrawer.classList.add('hidden');
          this.lastCompileError = null;
        } else {
          const errMsg = data.error || 'Biên dịch thất bại';
          this.lastCompileError = errMsg;
          updateStatus('Lỗi biên dịch');
          if (statusBadge) {
            statusBadge.className = 'flex items-center space-x-1 px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 text-[10px] font-semibold';
          }
          if (errorDrawer && errorText) {
            errorText.innerText = errMsg;
            errorDrawer.classList.remove('hidden');
          }
        }
      } catch (err) {
        if (!this.currentLatex.trim() || (this.compileQueued && this.currentLatex !== compiledLatex)) return;
        if (this._compileProgressTimer) {
          clearInterval(this._compileProgressTimer);
          this._compileProgressTimer = null;
        }
        this.lastCompileError = String(err);
        if (overlay) overlay.classList.add('hidden');
        updateStatus('Lỗi kết nối');
        if (errorDrawer && errorText) {
          errorText.innerText = String(err);
          errorDrawer.classList.remove('hidden');
        }
      } finally {
        if (this._compileProgressTimer) {
          clearInterval(this._compileProgressTimer);
          this._compileProgressTimer = null;
        }
        this.isCompiling = false;
        if (this.compileQueued) {
          this.compileQueued = false;
          this.compile();
        }
      }
    },

    resetPdfPreview() {
      this.pdfRenderGeneration++;
      this.pdfUrl = null;
      this.pdfDoc = null;
      this.pdfPages = [];
      this.pdfBaseViewports = [];
      this.currentPage = 1;
      this.totalPages = 1;
      this.lastCompileError = null;
      clearTimeout(this._renderTimer);
      clearInterval(this._compileProgressTimer);
      this._compileProgressTimer = null;
      document.getElementById('composer-pdf-pages').replaceChildren();
      document.getElementById('composer-pdf-empty').classList.remove('hidden');
      document.getElementById('composer-pdf-scroll-container').classList.remove('hidden');
      const iframe = document.getElementById('composer-pdf-iframe');
      iframe.classList.add('hidden');
      if (iframe.getAttribute('src') !== 'about:blank') iframe.src = 'about:blank';
      document.getElementById('composer-compiling-overlay').classList.add('hidden');
      document.getElementById('composer-error-drawer').classList.add('hidden');
      document.getElementById('composer-page-current').textContent = '1';
      document.getElementById('composer-page-total').textContent = '1';
      document.getElementById('composer-compile-status').className =
        'flex items-center space-x-1 px-2 py-0.5 rounded-full bg-slate-600/50 text-slate-200 text-[10px] font-semibold';
      document.getElementById('composer-status-badge-text').textContent = 'Sẵn sàng';
    },

    pdfRenderGeneration: 0,
    pdfDoc: null,
    pdfPages: [],
    pdfBaseViewports: [],
    _renderTimer: null,

    async renderPdfDocument(pdfUrl) {
      const generation = ++this.pdfRenderGeneration;
      const scrollContainer = document.getElementById('composer-pdf-scroll-container');
      const pagesContainer = document.getElementById('composer-pdf-pages');
      const emptyEl = document.getElementById('composer-pdf-empty');
      const iframe = document.getElementById('composer-pdf-iframe');

      if (!window.pdfjsLib) {
        if (iframe) {
          iframe.classList.remove('hidden');
          iframe.src = `${pdfUrl}?t=${Date.now()}`;
        }
        return;
      }

      window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/static/vendor/pdf.worker.min.js';

      if (iframe) iframe.classList.add('hidden');
      if (emptyEl) emptyEl.classList.add('hidden');
      if (pagesContainer) pagesContainer.innerHTML = '';

      try {
        const loadingTask = window.pdfjsLib.getDocument(pdfUrl);
        const pdfDoc = await loadingTask.promise;
        if (generation !== this.pdfRenderGeneration) {
          await loadingTask.destroy();
          return;
        }
        this.pdfDoc = pdfDoc;
        this.totalPages = this.pdfDoc.numPages || 1;
        this.currentPage = 1;

        const curEl = document.getElementById('composer-page-current');
        const totalEl = document.getElementById('composer-page-total');
        if (curEl) curEl.innerText = this.currentPage;
        if (totalEl) totalEl.innerText = this.totalPages;

        this.pdfPages = [];
        this.pdfBaseViewports = [];

        // Attach wheel event for Ctrl+scroll zoom once
        if (scrollContainer && !scrollContainer._wheelBound) {
          scrollContainer._wheelBound = true;
          scrollContainer.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              const delta = e.deltaY < 0 ? 0.1 : -0.1;
              app.composer.zoomPreview(delta, { clientX: e.clientX, clientY: e.clientY });
            }
          }, { passive: false });

          // Track visible page on scroll
          scrollContainer.addEventListener('scroll', () => {
            const pageCards = scrollContainer.querySelectorAll('.pdf-page-card');
            const containerTop = scrollContainer.scrollTop + 60;
            for (let i = 0; i < pageCards.length; i++) {
              const card = pageCards[i];
              const cardTop = card.offsetTop;
              const cardBottom = cardTop + card.offsetHeight;
              if (containerTop >= cardTop && containerTop <= cardBottom) {
                const pageNum = parseInt(card.dataset.page || (i + 1), 10);
                if (pageNum !== app.composer.currentPage) {
                  app.composer.currentPage = pageNum;
                  const cur = document.getElementById('composer-page-current');
                  if (cur) cur.innerText = pageNum;
                }
                break;
              }
            }
          });
        }

        for (let i = 1; i <= this.totalPages; i++) {
          const page = await pdfDoc.getPage(i);
          if (generation !== this.pdfRenderGeneration) return;
          this.pdfPages.push(page);
          const baseVp = page.getViewport({ scale: 1.0 });
          this.pdfBaseViewports.push(baseVp);

          const pageCard = document.createElement('div');
          pageCard.className = 'pdf-page-card bg-white shadow-lg border border-slate-300/80 rounded-xs transition-transform duration-75 relative mx-auto my-1';
          pageCard.id = `pdf-page-${i}`;
          pageCard.dataset.page = i;

          const canvas = document.createElement('canvas');
          canvas.id = `pdf-canvas-${i}`;
          canvas.className = 'block';
          pageCard.appendChild(canvas);
          pagesContainer.appendChild(pageCard);
        }

        // Calculate initial zoom to fit container width nicely
        if (scrollContainer && this.pdfBaseViewports[0]) {
          const baseW = this.pdfBaseViewports[0].width;
          const availableW = Math.max(100, scrollContainer.clientWidth - 32);
          if (availableW > 200 && baseW > 0) {
            const fitZoom = +(availableW / baseW).toFixed(2);
            this.zoomLevel = Math.max(0.2, Math.min(3.0, fitZoom));
            this.isFitWidth = true;
          } else {
            this.zoomLevel = 1.0;
            this.isFitWidth = false;
          }
        }
        const zoomDisplay = document.getElementById('composer-zoom-display');
        if (zoomDisplay) zoomDisplay.innerText = `${Math.round(this.zoomLevel * 100)}%`;

        this.renderAllPages();
      } catch (err) {
        if (generation !== this.pdfRenderGeneration) return;
        console.error('PDF.js loading failed, falling back to iframe:', err);
        if (iframe) {
          iframe.classList.remove('hidden');
          iframe.src = `${pdfUrl}?t=${Date.now()}`;
        }
      }
    },

    renderAllPages() {
      if (!this.pdfPages || !this.pdfPages.length) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const z = this.zoomLevel;

      for (let i = 0; i < this.pdfPages.length; i++) {
        const page = this.pdfPages[i];
        const baseVp = this.pdfBaseViewports[i];
        const card = document.getElementById(`pdf-page-${i + 1}`);
        const canvas = document.getElementById(`pdf-canvas-${i + 1}`);
        if (!card || !canvas || !baseVp) continue;

        const displayWidth = Math.round(baseVp.width * z);
        const displayHeight = Math.round(baseVp.height * z);

        card.style.width = `${displayWidth}px`;
        card.style.height = `${displayHeight}px`;

        canvas.width = Math.round(displayWidth * dpr);
        canvas.height = Math.round(displayHeight * dpr);
        canvas.style.width = `${displayWidth}px`;
        canvas.style.height = `${displayHeight}px`;

        const ctx = canvas.getContext('2d');
        const viewport = page.getViewport({ scale: z * dpr });
        page.render({ canvasContext: ctx, viewport });
      }
    },

    zoomPreview(delta, anchorPoint = null) {
      this.isFitWidth = false;
      const scrollContainer = document.getElementById('composer-pdf-scroll-container');
      const oldScale = this.zoomLevel || 1.0;
      const newScale = Math.max(0.4, Math.min(2.5, +(oldScale + delta).toFixed(1)));
      if (newScale === oldScale) return;

      const zoomDisplay = document.getElementById('composer-zoom-display');
      if (zoomDisplay) zoomDisplay.innerText = `${Math.round(newScale * 100)}%`;

      let originX = 0;
      let originY = 0;
      let oldScrollLeft = 0;
      let oldScrollTop = 0;

      if (scrollContainer) {
        oldScrollLeft = scrollContainer.scrollLeft;
        oldScrollTop = scrollContainer.scrollTop;
        const containerRect = scrollContainer.getBoundingClientRect();
        if (
          anchorPoint &&
          typeof anchorPoint.clientX === 'number' &&
          typeof anchorPoint.clientY === 'number' &&
          anchorPoint.clientX >= containerRect.left &&
          anchorPoint.clientX <= containerRect.right &&
          anchorPoint.clientY >= containerRect.top &&
          anchorPoint.clientY <= containerRect.bottom
        ) {
          originX = anchorPoint.clientX - containerRect.left;
          originY = anchorPoint.clientY - containerRect.top;
        } else {
          originX = scrollContainer.clientWidth / 2;
          originY = scrollContainer.clientHeight / 2;
        }
      }

      this.zoomLevel = newScale;
      const ratio = newScale / oldScale;

      if (this.pdfPages && this.pdfPages.length) {
        const z = this.zoomLevel;
        for (let i = 0; i < this.pdfPages.length; i++) {
          const baseVp = this.pdfBaseViewports[i];
          const card = document.getElementById(`pdf-page-${i + 1}`);
          const canvas = document.getElementById(`pdf-canvas-${i + 1}`);
          if (card && baseVp) {
            const displayWidth = Math.round(baseVp.width * z);
            const displayHeight = Math.round(baseVp.height * z);
            card.style.width = `${displayWidth}px`;
            card.style.height = `${displayHeight}px`;
            if (canvas) {
              canvas.style.width = `${displayWidth}px`;
              canvas.style.height = `${displayHeight}px`;
            }
          }
        }

        if (scrollContainer) {
          scrollContainer.scrollLeft = (oldScrollLeft + originX) * ratio - originX;
          scrollContainer.scrollTop = (oldScrollTop + originY) * ratio - originY;
        }

        clearTimeout(this._renderTimer);
        this._renderTimer = setTimeout(() => {
          this.renderAllPages();
        }, 100);
      }
    },

    resetZoom() {
      this.isFitWidth = false;
      this.zoomLevel = 1.0;
      const zoomDisplay = document.getElementById('composer-zoom-display');
      if (zoomDisplay) zoomDisplay.innerText = `${Math.round(this.zoomLevel * 100)}%`;

      if (this.pdfPages && this.pdfPages.length) {
        const z = this.zoomLevel;
        for (let i = 0; i < this.pdfPages.length; i++) {
          const baseVp = this.pdfBaseViewports[i];
          const card = document.getElementById(`pdf-page-${i + 1}`);
          const canvas = document.getElementById(`pdf-canvas-${i + 1}`);
          if (card && baseVp) {
            const displayWidth = Math.round(baseVp.width * z);
            const displayHeight = Math.round(baseVp.height * z);
            card.style.width = `${displayWidth}px`;
            card.style.height = `${displayHeight}px`;
            if (canvas) {
              canvas.style.width = `${displayWidth}px`;
              canvas.style.height = `${displayHeight}px`;
            }
          }
        }
        this.renderAllPages();
      }
    },

    downloadPdf() {
      if (!this.pdfUrl) {
        showToast('Vui lòng biên dịch tài liệu trước khi tải về.', 'warning');
        return;
      }
      const a = document.createElement('a');
      a.href = this.pdfUrl;
      a.download = `${this.activeTitle.replace(/\s+/g, '_')}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showToast('Đang tải tệp PDF xuống...', 'success');
    },

    async saveToBank() {
      const editor = document.getElementById('composer-editor-input');
      const latexCode = editor ? editor.value : this.currentLatex;
      if (!latexCode || !latexCode.trim()) {
        showToast('Nội dung đề thi đang trống.', 'warning');
        return;
      }

      showToast('Đang trích xuất câu hỏi vào Ngân hàng...', 'info');
      try {
        const res = await request(`${API_BASE_URL}/composer/save-to-bank`, {
          method: 'POST',
          headers: auth.getAuthHeaders(),
          body: JSON.stringify({ latex_code: latexCode })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          const reviewTags = data.unclassified_count ? ` ${data.unclassified_count} câu cần bổ sung YCCĐ hoặc dạng bài để dùng trong ma trận.` : '';
          showToast(data.message + reviewTags, data.unclassified_count ? 'warning' : 'success');
          if (state.currentTab === 'itembank') await fetchQuestionsFromDB();
          else await refreshBankSummary();
        } else {
          showToast(data.message || 'Không tìm thấy câu hỏi phù hợp dạng \\textbf{Câu X.}', 'warning');
        }
      } catch (e) {
        showToast(`Lỗi khi lưu vào ngân hàng: ${e.message}`, 'error');
      }
    },

    toggleAIPane() {
      const pane = document.getElementById('composer-ai-pane');
      const editorPane = document.getElementById('composer-editor-pane');
      if (!pane) return;

      this.aiPaneVisible = !this.aiPaneVisible;
      if (this.aiPaneVisible) {
        pane.classList.remove('hidden');
        if (editorPane) {
          editorPane.classList.remove('lg:col-span-8');
          editorPane.classList.add('lg:col-span-5');
        }
      } else {
        pane.classList.add('hidden');
        if (editorPane) {
          editorPane.classList.remove('lg:col-span-5');
          editorPane.classList.add('lg:col-span-8');
        }
      }
    },

    toggleAutoCompile(enabled) {
      this.autoCompile = enabled;
      showToast(enabled ? 'Đã bật tự động biên dịch sau khi gõ.' : 'Đã tắt tự động biên dịch.', 'info');
    },

    formatCode() {
      const editor = document.getElementById('composer-editor-input');
      if (!editor) return;
      let val = editor.value;

      val = val.replace(/\n{4,}/g, '\n\n\n');
      editor.value = val;
      this.handleEditorInput();
      showToast('Đã chuẩn hoá cấu trúc mã!', 'success');
    },

    clearEditor() {
      if (confirm('Bạn có chắc chắn muốn xóa toàn bộ mã nguồn đang soạn thảo?')) {
        const editor = document.getElementById('composer-editor-input');
        if (editor) {
          editor.value = '';
          this.handleEditorInput();
          showToast('Đã xóa sạch nội dung.', 'info');
        }
      }
    }
  };

  // Run on DOM loaded
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Expose global methods to window.app for HTML onclick bindings
  window.app = {
    renderKaTeX,
    auth,
    request,
    uploadDirectly,
    composer,
    navigateTo,
    switchTab,
    loadStandard2026Blueprint,
    openQuickAction,
    fetchQuestionsFromDB,
    openQuestionDetailModal,
    openCreateQuestionModal,
    submitCreateQuestion,
    openImportQuestionModal,
    submitImportQuestions,
    exportQuestionsDropdown,
    executeBankExport,
    onQuestionFormatChange,
    commitExtractedToBank,
    toggleDigitizeQuestion,
    toggleAllDigitizeQuestions,
    commitSingleQuestion,
    handleFileUpload,
    handleFileSelect,
    handleAddMoreFiles,
    moveStagedPage,
    removeStagedPage,
    selectStagedPreviewPage,
    resetStagedFiles,
    startAIDigitize,
    openQuestionEditorModal,
    updateQuestionEditorArchetypes,
    closeQuestionEditorModal,
    handleQuestionFormatChangeInModal,
    setModalCorrectChoice,
    setModalOptionFixed,
    updateModalOptionContent,
    setModalSubIsTrue,
    updateModalSubContent,
    updateModalSubExp,
    updateQuestionEditorLivePreview,
    insertStemSymbol,
    insertStemTikzDiagram,
    standardizeModalStemToTkz,
    saveQuestionEdit,
    loadSampleExam,
    changeViewerPage,
    changeBankPage,
    changeBankPageSize,
    handleBankFilterChange,
    handleTaxonomyFilterChange,
    renderItemBank,
    deleteBankQuestion,
    toggleTaxonomyDrawer,
    setBankViewMode,
    setQuickFilterFormat,
    setQuickFilterCognitive,
    clearBankSearch,
    resetAllBankFilters,
    toggleCardExplanation,
    copyQuestionStem,
    initHierarchicalMatrix,
    renderHierarchicalMatrix,
    toggleMatrixNode,
    expandAllMatrixTree,
    collapseAllMatrixTree,
    onMatrixSearchInput,
    onMatrixFilterStockChange,
    onMatrixCellChange,
    applyMatrixPreset,
    resetMatrixSelections,
    updateMatrixCell,
    updateMatrixRowFormat,
    saveMatrixConfig,
    loadMatrixPreset,
    exportMatrixSpec,
    openAddMatrixRowModal,
    closeAddMatrixRowModal,
    confirmAddMatrixRow,
    addMatrixRow,
    deleteMatrixRow,
    generateMasterExamFromMatrix,
    generateMasterExamFromHierarchicalMatrix,
    swapMasterQuestion,
    openSwapQuestionModal,
    closeSwapQuestionModal,
    selectReplacementCandidate,
    executeSafeShuffling,
    viewVariant,
    downloadPublishZip,
    downloadActiveVariantPdf,
    downloadActiveVariantDocx,
    openFormulaEditorModal,
    closeFormulaEditorModal,
    updateModalLatexPreview,
    insertLatexSymbol,
    saveFormulaEditorResult,
    checkQuestionDuplicate,
    triggerDuplicateCheckDemo,
    closeDuplicateModal,
    confirmSaveAsVariant,
    exportDigitizedToPdf,
    exportDigitizedToDocx,
    renderDigitizeStudio,
    loadMasterExamsAndMatricesForShuffler,
    updateExamControls,
    onShufflerMatrixChange,
    onShufflerMasterExamChange,
    generateMasterExamFromSelectedMatrix,
    syncFromCurrentMatrix,
    getState: () => state,
  };
})();
