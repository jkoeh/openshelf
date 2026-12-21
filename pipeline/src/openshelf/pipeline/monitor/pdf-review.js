'use strict';
(() => {
  const endpoint = '/api/pdf-review';
  const dialog = $('pdf-review');
  const roles = new Map([
    ['chapter', 'Chapter'], ['heading', 'Heading'], ['subheading', 'Subheading'],
    ['paragraph', 'Paragraph'], ['quote', 'Quotation'], ['list', 'List'],
    ['caption', 'Caption'], ['footnote', 'Footnote'], ['sidebar', 'Sidebar'],
    ['artifact', 'Exclude from EPUB'],
  ]);
  const headingRoles = new Set(['chapter', 'heading', 'subheading']);
  const styleTags = ['strong', 'em', 'mark'];
  const providerNames = new Map([
    ['docling', 'Docling'], ['pdfplumber', 'pdfplumber'], ['pypdf', 'pypdf'],
    ['qwen3:8b', 'Qwen3 review'], ['qwen3:8b-partial', 'Partial Qwen3 review'],
    ['layout-only', 'Layout only'],
  ]);
  const edits = new Map();
  const positions = new Map();
  let review, pageNumber, pendingPage, imageURL, approvedId;
  let checking = false, approving = false, renderedPage = false;

  function setText(id, value) {
    const node = $(id);
    if (node.textContent !== value) node.textContent = value;
  }

  async function refreshReview() {
    if (checking || closed) return;
    checking = true;
    try {
      const {review: next, progress} = await api(endpoint);
      const available = next && next.id !== approvedId ? next : null;
      if (available?.id !== review?.id) {
        if (dialog.open) {
          if (approving && $('confirm').open) $('confirm').close('cancel');
          dialog.close();
          $('notice').textContent = 'The previous PDF review is no longer available.';
        }
        clearReview();
      }
      review = available;
      const banner = $('pdf-ready');
      banner.hidden = !review && !progress;
      $('pdf-open').hidden = !review;
      if (review) {
        setText('pdf-ready-label', 'Ready for PDF review');
        setText('pdf-ready-title', review.title);
        setText('pdf-ready-note', `${review.pages} ${review.pages === 1 ? 'page' : 'pages'} · Approve the reading copy to start narration`);
      } else if (progress) {
        setText('pdf-ready-label', 'PDF conversion');
        setText('pdf-ready-title', 'Converting PDF');
        setText('pdf-ready-note', progress);
      } else {
        setText('pdf-ready-title', '');
        setText('pdf-ready-note', '');
      }
    } catch {
      // Retry transient local reads on the next poll. Queue status is independent.
    } finally {
      checking = false;
    }
  }

  function clearReview() {
    pendingPage?.abort();
    releaseImage();
    edits.clear();
    positions.clear();
    pageNumber = undefined;
    setText('pdf-title', '');
    setText('pdf-source', '');
    $('pdf-chapters').replaceChildren();
    $('pdf-original-content').replaceChildren();
    $('pdf-reading-content').replaceChildren();
  }

  function renderOutline() {
    const chapters = new Map(review.chapters.map(chapter => [chapter.id, chapter]));
    for (const {id, role, text, page} of edits.values()) {
      if (role === 'chapter') chapters.set(id, {id, page, text});
      else chapters.delete(id);
    }
    const list = $('pdf-chapters');
    list.replaceChildren();
    const sorted = [...chapters.values()].sort((a, b) => a.page - b.page
      || (positions.get(a.id) ?? 0) - (positions.get(b.id) ?? 0));
    for (const {page, text} of sorted) {
      const item = element('li');
      const link = element('button', undefined, 'pdf-chapter');
      link.append(element('span', text || 'Untitled chapter'), element('small', `Page ${page}`));
      link.addEventListener('click', () => {
        $('pdf-outline').open = false;
        $('pdf-page').focus();
        loadPage(page);
      });
      item.append(link);
      list.append(item);
    }
    if (!sorted.length) list.append(element('li', 'No chapter headings detected.', 'pdf-empty-outline'));
    setText('pdf-chapter-count', String(sorted.length));
    setText('pdf-stat-chapters', String(sorted.length));
    setText('pdf-stat-chapter-label', sorted.length === 1 ? ' chapter' : ' chapters');
  }

  function renderStats() {
    const figures = $('pdf-stats');
    figures.replaceChildren();
    for (const [value, singular, plural] of [
      [review.pages, 'page', 'pages'], [review.chapters.length, 'chapter', 'chapters'],
      [review.tables, 'table', 'tables'], [review.removed, 'block excluded', 'blocks excluded'],
      [review.uncertain, 'uncertain block', 'uncertain blocks'],
    ]) {
      const figure = element('li');
      const count = element('strong', value);
      const label = element('span', ` ${value === 1 ? singular : plural}`);
      if (singular === 'chapter') {
        count.id = 'pdf-stat-chapters';
        label.id = 'pdf-stat-chapter-label';
      }
      figure.append(count, label);
      figures.append(figure);
    }
  }

  function showReview() {
    if (!review || dialog.open) return;
    setText('pdf-title', review.title);
    const language = review.language === 'zh' ? 'Mandarin Chinese' : 'English';
    setText('pdf-source', [language, providerNames.get(review.engine), providerNames.get(review.reviewer)].filter(Boolean).join(' · '));
    renderStats();
    renderOutline();
    $('pdf-outline').open = false;
    $('pdf-uncertain').hidden = !review.uncertain;
    $('pdf-feedback').hidden = true;
    $('pdf-page').max = review.pages;
    dialog.showModal();
    loadPage(pageNumber || 1);
  }

  function releaseImage() {
    if (imageURL) URL.revokeObjectURL(imageURL);
    imageURL = undefined;
  }

  async function loadOriginal(path, number, signal, retry = true) {
    const pane = $('pdf-original-content');
    try {
      const response = await fetch(`${path}.png`, {
        headers: {'X-Monitor-Token': token}, cache: 'no-store', credentials: 'omit', signal,
      });
      if (response.status === 404 && retry) {
        await new Promise(resolve => setTimeout(resolve, 900));
        if (!signal.aborted) await loadOriginal(path, number, signal, false);
        return;
      }
      if (!response.ok || response.headers.get('Content-Type') !== 'image/png') throw new Error();
      const data = await response.blob();
      if (signal.aborted) return;
      releaseImage();
      imageURL = URL.createObjectURL(data);
      const image = element('img');
      image.alt = `Original PDF page ${number}`;
      image.src = imageURL;
      pane.replaceChildren(image);
    } catch {
      if (signal.aborted) return;
      const retryButton = element('button', 'Reload original page', 'secondary');
      retryButton.addEventListener('click', () => {
        pane.replaceChildren(element('p', 'Loading original page…'));
        loadOriginal(path, number, signal);
      });
      pane.replaceChildren(element('p', 'The original page image is unavailable.'), retryButton);
    }
  }

  async function loadPage(number) {
    if (!review || number < 1 || number > review.pages || !Number.isInteger(number)) return;
    pendingPage?.abort();
    pendingPage = new AbortController();
    const {signal} = pendingPage;
    const path = `${endpoint}/${review.id}/pages/${number}`;
    const pane = $('pdf-reading-content');
    const loading = element('p', 'Loading converted text…', 'pdf-placeholder');
    loading.setAttribute('role', 'status');
    pageNumber = number;
    renderedPage = false;
    updateApproval();
    $('pdf-page').value = String(number);
    setText('pdf-page-total', `of ${review.pages}`);
    $('pdf-prev').disabled = number === 1;
    $('pdf-next').disabled = number === review.pages;
    $('pdf-scroll').scrollTop = 0;
    releaseImage();
    $('pdf-original-content').replaceChildren(element('p', 'Loading original page…'));
    pane.replaceChildren(loading);
    loadOriginal(path, number, signal);
    try {
      const {blocks} = await api(path, undefined, signal);
      if (signal.aborted) return;
      pane.replaceChildren();
      for (const [index, block] of blocks.entries()) {
        positions.set(block.id, index);
        pane.append(renderBlock(block));
      }
      if (!blocks.length) pane.append(element('p', 'No text was extracted from this page.', 'pdf-placeholder'));
      renderOutline();
      renderedPage = true;
      updateApproval();
    } catch (error) {
      if (signal.aborted) return;
      const message = element('p', error.message, 'pdf-placeholder');
      message.setAttribute('role', 'alert');
      const retryButton = element('button', 'Reload converted text', 'secondary');
      retryButton.addEventListener('click', () => loadPage(number));
      pane.replaceChildren(message, retryButton);
    }
  }

  function styledText(node, text, spans = []) {
    if (!spans.length) {
      node.textContent = text;
      return;
    }
    const characters = Array.from(text);
    const events = new Map([[0, []], [characters.length, []]]);
    for (const {start, end, style} of spans) {
      const index = styleTags.indexOf(style);
      if (index < 0 || !Number.isInteger(start) || !Number.isInteger(end)
          || start < 0 || start >= end || end > characters.length) continue;
      for (const [position, delta] of [[start, 1], [end, -1]]) {
        if (!events.has(position)) events.set(position, []);
        events.get(position).push([index, delta]);
      }
    }
    const active = [0, 0, 0];
    let previous = 0;
    for (const [position, changes] of [...events.entries()].sort(([first], [second]) => first - second)) {
      if (previous < position) {
        let content = document.createTextNode(characters.slice(previous, position).join(''));
        for (let index = styleTags.length - 1; index >= 0; index--) {
          if (!active[index]) continue;
          const wrapper = element(styleTags[index]);
          wrapper.append(content);
          content = wrapper;
        }
        node.append(content);
      }
      for (const [index, delta] of changes) active[index] += delta;
      previous = position;
    }
  }

  function tableBlock(block) {
    if (!block.columns) {
      const text = element('p');
      styledText(text, block.text, block.spans);
      return text;
    }
    const scroll = element('div', undefined, 'pdf-table-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Table columns');
    const table = element('table');
    if (block.columns.some(heading => heading.trim())) {
      const row = element('tr');
      for (const heading of block.columns) {
        const cell = element('th', heading);
        cell.scope = 'col';
        row.append(cell);
      }
      const thead = element('thead');
      thead.append(row);
      table.append(thead);
    }
    const tbody = element('tbody');
    for (const values of block.rows ?? []) {
      const row = element('tr');
      row.append(...values.map(value => element('td', value)));
      tbody.append(row);
    }
    table.append(tbody);
    scroll.append(table);
    return scroll;
  }

  function formattedBlock(block, role, text) {
    if (role === 'table') return tableBlock(block);
    const tags = {chapter: 'h4', heading: 'h4', subheading: 'h5', quote: 'blockquote', sidebar: 'aside'};
    const spans = text === block.text ? block.spans : undefined;
    if (role === 'list') {
      const list = element('ul');
      let offset = 0;
      for (const line of text.split('\n')) {
        const end = offset + Array.from(line).length;
        const lineSpans = spans?.filter(span => span.start < end && span.end > offset)
          .map(span => ({...span, start: Math.max(0, span.start - offset), end: Math.min(end, span.end) - offset}));
        const item = element('li');
        styledText(item, line, lineSpans);
        list.append(item);
        offset = end + 1;
      }
      return list;
    }
    const content = element(tags[role] || 'p');
    styledText(content, text, spans);
    return content;
  }

  function headingValid(text) {
    return text.trim().length > 0 && Array.from(text).length <= 300 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(text);
  }

  function renderBlock(block) {
    const article = element('div', undefined, 'pdf-block');
    const content = element('div', undefined, 'pdf-block-text');
    const labels = element('div', undefined, 'pdf-block-labels');
    const label = element('span', undefined, 'pdf-role-label');
    labels.append(label);
    if (block.uncertain) labels.append(element('span', 'Uncertain', 'pdf-uncertain-label'));
    article.append(labels, content);
    if (block.role === 'table') {
      label.textContent = 'Table';
      content.append(tableBlock(block));
      return article;
    }

    const editor = element('details', undefined, 'pdf-block-editor');
    editor.append(element('summary', 'Edit block'));
    const fields = element('div', undefined, 'pdf-block-fields');
    const roleLabel = element('label', 'Block role');
    const roleInput = element('select');
    for (const [value, name] of roles) roleInput.add(new Option(name, value));
    const textLabel = element('label', 'Heading text');
    const textInput = element('input');
    textInput.maxLength = 600;
    const original = edits.get(block.id);
    roleInput.value = original?.role ?? block.role;
    textInput.value = original?.text ?? block.text;
    const problem = element('p', 'Enter a heading of 1–300 characters.', 'pdf-heading-error');
    problem.setAttribute('role', 'status');
    const reset = element('button', 'Reset block', 'secondary');
    roleLabel.append(roleInput);
    textLabel.append(textInput);
    fields.append(roleLabel, textLabel, problem, reset);
    editor.append(fields);
    article.append(editor);

    function showBlock(change) {
      const role = roleInput.value;
      const heading = headingRoles.has(role);
      const text = heading ? textInput.value.trim() : block.text;
      const textChanged = heading && text !== block.text;
      textLabel.hidden = !heading;
      problem.hidden = !textChanged || headingValid(text);
      textInput.setAttribute('aria-invalid', String(!problem.hidden));
      if (change) {
        if (role !== block.role || textChanged) edits.set(block.id, {id: block.id, page: block.page, role, text, textChanged});
        else edits.delete(block.id);
        renderOutline();
        updateApproval();
      }
      reset.hidden = !edits.has(block.id);
      article.dataset.role = role;
      label.textContent = roles.get(role);
      content.replaceChildren(formattedBlock(block, role, text));
    }

    roleInput.addEventListener('change', () => showBlock(true));
    textInput.addEventListener('input', () => showBlock(true));
    reset.addEventListener('click', () => {
      roleInput.value = block.role;
      textInput.value = block.text;
      showBlock(true);
      roleInput.focus();
    });
    showBlock(false);
    return article;
  }

  function updateApproval() {
    const invalid = [...edits.values()].find(edit => edit.textChanged && !headingValid(edit.text));
    setText('pdf-edit-count', invalid ? `Check the heading text on page ${invalid.page}.`
      : edits.size > 512 ? 'Reduce the review to 512 changed blocks.'
      : edits.size ? `${edits.size} ${edits.size === 1 ? 'block changed' : 'blocks changed'}`
      : 'Review the reading copy before narration starts.');
    $('pdf-approve').disabled = approving || !renderedPage || !!invalid || edits.size > 512;
  }

  async function approveReview() {
    const id = review?.id;
    if (!id || approving || $('pdf-approve').disabled) return;
    const changes = [...edits.values()].map(({id, role, text, textChanged}) => textChanged ? {id, role, text} : {id, role});
    if (new TextEncoder().encode(JSON.stringify({id, edits: changes})).length > 256 * 1024) {
      setText('pdf-feedback', 'The edits exceed the review size limit. Shorten or reset some headings.');
      $('pdf-feedback').hidden = false;
      return;
    }
    approving = true;
    updateApproval();
    try {
      if (!await confirm('Approve this PDF for narration?', 'Studio will use this reading copy and your edits for the audiobook.', 'Approve for narration')) return;
      if (review?.id !== id || !dialog.open) return;
      $('pdf-feedback').hidden = true;
      await api(`${endpoint}/approve`, {id, edits: changes});
      approvedId = id;
      if (review?.id === id) {
        dialog.close();
        clearReview();
        review = null;
        $('pdf-ready').hidden = true;
        setText('pdf-ready-title', '');
      }
      $('notice').textContent = 'PDF approved. Preparing narration.';
      refreshReview();
    } catch (error) {
      $('pdf-feedback').textContent = error.message;
      $('pdf-feedback').hidden = false;
    } finally {
      approving = false;
      updateApproval();
    }
  }

  $('pdf-open').addEventListener('click', showReview);
  $('pdf-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    pendingPage?.abort();
    releaseImage();
    $('pdf-original-content').replaceChildren();
    $('pdf-reading-content').replaceChildren();
  });
  $('pdf-prev').addEventListener('click', () => loadPage(pageNumber - 1));
  $('pdf-next').addEventListener('click', () => loadPage(pageNumber + 1));
  $('pdf-uncertain').addEventListener('click', () => loadPage(review.first_uncertain));
  $('pdf-page-form').addEventListener('submit', event => {
    event.preventDefault();
    loadPage($('pdf-page').valueAsNumber);
  });
  $('pdf-approve').addEventListener('click', approveReview);
  $('refresh').addEventListener('click', refreshReview);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshReview(); });
  refreshReview();
  setInterval(() => { if (!document.hidden) refreshReview(); }, 4000);
})();
