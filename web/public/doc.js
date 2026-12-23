// The docs page's one script: its search, the section being read lit in the contents, and the
// instructions for an AI chat. Which chapter shows is the page's CSS alone, by its address.
(() => {
  const root = document.documentElement;
  const chapters = [...document.querySelectorAll('.chapter')];
  root.classList.add('js');

  // The contents: folded on a phone, the section being read lit.
  const open = document.getElementById('toc-open');
  const fold = (shown) => open?.setAttribute('aria-expanded', String(shown));
  open?.addEventListener('click', () => fold(open.getAttribute('aria-expanded') !== 'true'));
  const links = new Map([...document.querySelectorAll('.toc a[href^="#"]')].map((a) => [a.hash.slice(1), a]));
  let lit = null;
  const light = () => {
    const chapter = chapters.find((c) => c.offsetParent);
    if (!chapter) return;
    const heads = [...chapter.querySelectorAll('h1, h2, h3')].map((h) => [h, links.get(h.id || (h.matches('h1') ? chapter.id : (h.closest('.kind')?.id ?? '')))]).filter(([, a]) => a);
    const line = parseFloat(getComputedStyle(root).scrollPaddingTop) + 24;
    let at = heads[0];
    for (const h of heads) if ((h[0].closest('.kind') ?? h[0]).getBoundingClientRect().top <= line) at = h;
    if (scrollY > 0 && innerHeight + scrollY >= root.scrollHeight - 2) at = heads.at(-1);
    const next = at?.[1] ?? null;
    if (next === lit) return;
    lit?.removeAttribute('aria-current');
    next?.setAttribute('aria-current', 'true');
    lit = next;
    // Kept in sight in a long list, without moving the page.
    const box = next?.closest('.toc-side');
    if (!box || box.scrollHeight <= box.clientHeight) return;
    const [r, b] = [next.getBoundingClientRect(), box.getBoundingClientRect()];
    if (r.top < b.top + 40 || r.bottom > b.bottom - 40) box.scrollTop += r.top - b.top - b.height / 2;
  };
  let due = false;
  const soon = () => {
    if (due) return;
    due = true;
    requestAnimationFrame(() => ((due = false), light()));
  };
  addEventListener('scroll', soon, { passive: true });
  addEventListener('resize', soon);
  // On a phone the chapters run past the edge: the one open is brought into the row.
  const tabs = document.querySelector('.tabs');
  const show = () => {
    const id = chapters.find((c) => c.offsetParent)?.id;
    const tab = tabs?.querySelector(`a[href="#${id}"]`);
    if (tab) tabs.scrollLeft = tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2;
  };
  addEventListener('hashchange', () => (fold(false), show(), soon()));
  show();
  light();
  // Again once loaded: the browser may only now have gone to the place the address names.
  addEventListener('load', () => (show(), light()));

  // The search: every heading that has an address, with the words under it. Read on the first use.
  const field = document.getElementById('find');
  const found = document.getElementById('found');
  let index = null;
  /** An element's words, a space between its cells and lines. */
  const words = (el) => {
    const parts = [...el.querySelectorAll('td, th, li, p, dt, dd')];
    return (parts.length ? parts.map((p) => p.textContent).join(' ') : el.textContent).replace(/\s+/g, ' ').trim();
  };
  const read = () => {
    const list = [];
    for (const chapter of chapters) {
      const name = chapter.dataset.name;
      let entry = null;
      const walk = (el) => {
        for (const child of el.children) {
          if (/^H[123]$/.test(child.tagName)) {
            const id = child.id || (child.tagName === 'H1' ? chapter.id : (child.closest('.kind')?.id ?? ''));
            if (id || !entry) list.push((entry = { id: id || chapter.id, name, title: child.textContent.trim(), text: '' }));
            else list.push((entry = { ...entry, title: child.textContent.trim(), text: '' }));
          } else if (child.querySelector('h1, h2, h3')) walk(child);
          else if (entry && !child.matches('svg, footer, .ai-text')) entry.text += ` ${words(child)}`;
        }
      };
      walk(chapter);
    }
    return list;
  };
  const rank = (e, words) => {
    const title = e.title.toLowerCase();
    const text = e.text.toLowerCase();
    let sum = 0;
    for (const w of words) {
      if (title.startsWith(w)) sum += 12;
      else if (title.includes(w)) sum += 8;
      else if (text.includes(w)) sum += 1;
      else return 0;
    }
    return sum;
  };
  const make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  const rows = () => [...found.querySelectorAll('a')];
  const pick = (i) => rows().forEach((a, j) => (a.classList.toggle('on', i === j), i === j && a.scrollIntoView({ block: 'nearest' })));
  const shut = () => (found.hidden = true);
  const search = () => {
    const asked = field.value.toLowerCase().split(/\s+/).filter(Boolean);
    if (!asked.length) return shut();
    index ??= read();
    const hits = index.map((e) => [rank(e, asked), e]).filter(([n]) => n > 0).sort((a, b) => b[0] - a[0]).slice(0, 12);
    found.replaceChildren(
      ...hits.map(([, e]) => {
        const a = make('a');
        a.href = `#${e.id}`;
        // From the start of a word a little before what was asked.
        const near = e.text.toLowerCase().indexOf(asked[0]);
        const at = near > 24 ? e.text.indexOf(' ', near - 24) : 0;
        a.append(make('b', e.title), make('small', e.name), make('p', (at ? '…' : '') + e.text.slice(at, at + 120).trim()));
        a.addEventListener('click', () => (shut(), field.blur()));
        return a;
      }),
    );
    if (!hits.length) found.append(make('div', 'Nothing matches. Try one word, such as “twap” or “passphrase”.', 'none'));
    found.hidden = false;
    pick(0);
  };
  if (field && found) {
    field.addEventListener('input', search);
    field.addEventListener('focus', search);
    field.addEventListener('keydown', (e) => {
      const list = rows();
      const at = list.findIndex((a) => a.classList.contains('on'));
      if (e.key === 'ArrowDown') pick(Math.min(list.length - 1, at + 1));
      else if (e.key === 'ArrowUp') pick(Math.max(0, at - 1));
      else if (e.key === 'Enter' && !found.hidden) list[at]?.click();
      else if (e.key === 'Escape') (shut(), field.blur());
      else return;
      e.preventDefault();
    });
    document.addEventListener('pointerdown', (e) => !field.parentElement.contains(e.target) && shut());
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
      e.preventDefault();
      field.focus();
    });
  }

  // The instructions for an AI chat, kept in one file, which the Frost Script editor copies too.
  const copy = document.getElementById('ai-copy');
  const shown = document.getElementById('ai-text');
  const note = document.getElementById('ai-note');
  if (!copy || !shown || !note) return;
  let text = '';
  fetch('/frost-script-ai.txt')
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => {
      text = t;
      shown.textContent = t;
      copy.disabled = false;
    })
    .catch(() => {
      shown.textContent = 'The instructions did not load: open /frost-script-ai.txt instead.';
    });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      note.textContent = 'Copied. Paste them into your AI chat, then your Pine Script v6 indicator.';
    } catch {
      // No clipboard here: open the text, selected, for the reader to copy.
      shown.closest('details').open = true;
      getSelection()?.selectAllChildren(shown);
      note.textContent = 'Selected below: copy it with Ctrl+C (⌘C on a Mac).';
    }
  });
})();
